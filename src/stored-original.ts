/** Originals from our own stores, for the handlers that can also fetch them. */

import {AbstractBlobStore} from 'abstract-blob-store'
import Sharp from 'sharp'
import {budgetSignal, MAX_INPUT_PIXELS, SERVE_READ_TIMEOUT_MS, STORE_LOOKUP_WAIT_MS, STORE_OP_TIMEOUT_MS} from './constants'
import {fetchImageWithFallbacks, OptionalFetchError} from './fetch-image'
import {fallbackImage, passthroughImage, realImage, ServedImage} from './served-image'
import {AcceptedContentTypes, mimeMagic, readStream, storeExistsBounded} from './utils'

/** A store that may hold the original, and what the log calls it there. */
export interface Place {
    store: AbstractBlobStore
    what: 'original' | 'rescued original' | 'retention original'
}

/** An original: from `place`, or fetched when there is none. */
export interface Original {
    image: ServedImage
    place?: Place
}

type Fetched = Awaited<ReturnType<typeof fetchImageWithFallbacks>>
type FetchOptions = Pick<NonNullable<Parameters<typeof fetchImageWithFallbacks>[5]>, 'deadlineAt' | 'optional' | 'signal' | 'rememberDead'>

/**
 * The first place that says it holds `key`; 'none' when each of them said no,
 * 'unknown' when none said yes and at least one did not say. `stop` ends it early.
 */
export async function findPlace(
    places: Place[], key: string, deadlineAt: number, log: any, stop?: AbortSignal,
): Promise<Place | 'none' | 'unknown'> {
    let unknown = false
    for (const place of places) {
        if (stop && stop.aborted) { return 'unknown' }
        const budget = budgetSignal(deadlineAt, STORE_OP_TIMEOUT_MS)
        const held = await storeExistsBounded(place.store, key, stop ? AbortSignal.any([stop, budget]) : budget, log, place.what)
        if (held) { return place }
        unknown = unknown || held === undefined
    }
    return unknown ? 'unknown' : 'none'
}

/**
 * Whether fetched bytes may win over a store that is late. A dead host may well
 * answer 200 with a page or a broken picture, and few clients can show a TIFF, which
 * an avatar passes on: those only count when the store has nothing.
 */
async function isPicture(bytes: Buffer): Promise<boolean> {
    if (!AcceptedContentTypes.includes((await mimeMagic(bytes)).toLowerCase())) { return false }
    return Sharp(bytes, {failOn: 'none', limitInputPixels: MAX_INPUT_PIXELS}).metadata().then(() => true, () => false)
}

const LATE = Symbol('late')

async function within<T>(promise: Promise<T>, ms: number): Promise<T | typeof LATE> {
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<typeof LATE>((resolve) => { timer = setTimeout(() => resolve(LATE), ms) })
    try {
        return await Promise.race([promise, late])
    } finally {
        clearTimeout(timer)
    }
}

/**
 * The original from the first place that holds it, or from `fetch` when none does.
 *
 * An object store now and then leaves a single object unanswered for seconds, and
 * asking again does not help, but the request that is waiting is answered as soon
 * as the object is free (#99). So a store that is late is not given up: `fetch` is
 * started next to it, the first real image wins and the other side is stopped. When
 * both have nothing, `fetch` is asked for the default image, inside the same deadline.
 *
 * Until every place has said no, a fetched image is a temporary answer, never
 * stored: the archives hold originals that are gone at their source, an old image
 * host may well answer with some other picture, and an upload must not be written
 * over. For the same reason a failed fetch marks the URL as dead only when no place
 * says that it holds the original.
 */
export async function originalOrFetch({places, key, deadlineAt, log, fetch, check, upgrade}: {
    places: Place[]
    key: string
    deadlineAt: number
    log: any
    fetch: (options: FetchOptions) => Promise<Fetched>
    /** Throws when the stored bytes are not usable: they then count as not stored. */
    check?: (bytes: Buffer, place: Place) => Promise<void>
    /**
     * The caller has another answer ready, and has asked the places already: a read
     * that is not done `until` then is an OptionalFetchError.
     */
    upgrade?: {place: Place | 'none', until: number}
}): Promise<Original> {
    const stop = new AbortController()
    let place: Place | 'none' | 'unknown' | undefined
    const lookup = (upgrade ? Promise.resolve(upgrade.place) : findPlace(places, key, deadlineAt, log, stop.signal))
        .then((found) => place = found)
    const fetchedImage = ({res, isFallback}: Fetched): ServedImage => {
        if (isFallback) { return fallbackImage(res.body, 'every mirror failed, default substituted') }
        return place === 'none' ? realImage(res.body) : passthroughImage(res.body, 'fetched while a store may hold the original')
    }
    const read = lookup.then(async (found): Promise<Original | undefined> => {
        if (typeof found === 'string' || stop.signal.aborted) { return undefined }
        try {
            const signal = AbortSignal.any([stop.signal, budgetSignal(deadlineAt, SERVE_READ_TIMEOUT_MS)])
            const bytes = await readStream(found.store.createReadStream({key, signal} as any), signal)
            if (check) { await check(bytes, found) }
            return {image: realImage(bytes), place: found}
        } catch (err) {
            if (!stop.signal.aborted) { log.warn({err: (err as Error).message, key, what: found.what}, 'stored original not readable') }
            return undefined
        }
    })

    // A lookup takes milliseconds, so it gets a short wait. A place that said yes is
    // worth the longer one: the other sources of an image we keep are often gone.
    let first: Original | typeof place | typeof LATE = await within(lookup, STORE_LOOKUP_WAIT_MS)
    if (first !== LATE) { first = await within(read, upgrade ? upgrade.until - Date.now() : STORE_OP_TIMEOUT_MS) }
    if (upgrade && first === LATE) {
        stop.abort()
        throw new OptionalFetchError(false)
    }
    if (first !== LATE) {
        // 'unknown' this early is a store that fails at once. A dead URL is remembered all
        // the same, or an outage would walk every mirror for each request; the mark hides
        // nothing we hold, since the stores are always asked first.
        return first as Original | undefined
            || {image: fetchedImage(await fetch({deadlineAt, rememberDead: typeof place === 'string'}))}
    }

    log.warn({key}, 'store is late, asking the other sources too')
    const walk = fetch({
        deadlineAt, optional: true, signal: stop.signal, rememberDead: lookup.then((found) => found === 'none'),
    }).catch((err) => {
        if (!(err instanceof OptionalFetchError)) { log.warn({err: (err as Error).message, key}, 'fetch next to a late store failed') }
        return undefined
    })
    const picture = walk.then(async (fetched) => fetched && await isPicture(fetched.res.body) ? fetched : undefined)
        .catch(() => undefined)
    const answer = await Promise.race([read, picture]) || await read || await walk
    stop.abort()
    if (!answer) {
        // the signal has ended the walk already, so this only asks for the default image
        return {image: fetchedImage(await fetch({deadlineAt, signal: stop.signal}))}
    }
    return 'image' in answer ? answer : {image: fetchedImage(answer)}
}
