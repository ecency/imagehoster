/** Originals from our own stores, for the handlers that can also fetch them. */

import {AbstractBlobStore} from 'abstract-blob-store'
import {budgetSignal, SERVE_READ_TIMEOUT_MS, STORE_LOOKUP_WAIT_MS, STORE_OP_TIMEOUT_MS} from './constants'
import {fetchImageWithFallbacks, OptionalFetchError} from './fetch-image'
import {AcceptedContentTypes, mimeMagic, readStream, storeExistsBounded} from './utils'

/** A store that may hold the original, and what the log calls it there. */
export interface Place {
    store: AbstractBlobStore
    what: 'original' | 'rescued original' | 'retention original'
}

export interface StoredOriginal extends Place {
    bytes: Buffer
}

type Fetched = Awaited<ReturnType<typeof fetchImageWithFallbacks>>
type FetchOptions = Pick<NonNullable<Parameters<typeof fetchImageWithFallbacks>[5]>, 'deadlineAt' | 'optional' | 'signal'>

/** The first place that says it holds `key`; one that stalls for `lookupMs` counts as a no. */
export async function findPlace(
    places: Place[], key: string, deadlineAt: number, lookupMs: number, log: any,
): Promise<Place | undefined> {
    for (const place of places) {
        if (await storeExistsBounded(place.store, key, budgetSignal(deadlineAt, lookupMs), log, place.what)) { return place }
    }
    return undefined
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
 * started next to it, the first real image wins and the other side is stopped (a
 * lookup still out ends on its own bound).
 * That fetch is `optional`: its failure must neither end the wait with the default
 * image nor mark a URL as dead that we may hold. Only when both sides have nothing
 * is `fetch` asked for the default image, inside the same deadline.
 */
export async function originalOrFetch({places, key, deadlineAt, log, fetch, check, impatient}: {
    places: Place[]
    key: string
    deadlineAt: number
    log: any
    fetch: (options: FetchOptions) => Promise<Fetched>
    /** Throws when the stored bytes are not usable: they then count as not stored. */
    check?: (original: StoredOriginal) => Promise<void>
    /** The caller has another answer ready: a store that is late counts as one without the original. */
    impatient?: boolean
}): Promise<{original: StoredOriginal, fetched?: undefined} | {original?: undefined, fetched: Fetched}> {
    const stop = new AbortController()
    const lookup = findPlace(places, key, deadlineAt, impatient ? STORE_LOOKUP_WAIT_MS : STORE_OP_TIMEOUT_MS, log)
    const read = lookup.then(async (place) => {
        if (!place || stop.signal.aborted) { return undefined }
        const signal = AbortSignal.any([stop.signal, budgetSignal(deadlineAt, SERVE_READ_TIMEOUT_MS)])
        const original = {...place, bytes: await readStream(place.store.createReadStream({key, signal} as any), signal)}
        if (check) { await check(original) }
        return original
    }).catch((err) => {
        if (!stop.signal.aborted) { log.warn({err: (err as Error).message, key}, 'stored original read failed, falling through to fetch') }
        return undefined
    })

    // A lookup takes milliseconds, so it gets a short wait. A place that said yes is
    // worth the longer one: the other sources of an image we keep are often gone.
    let first: Place | StoredOriginal | typeof LATE | undefined = await within(lookup, STORE_LOOKUP_WAIT_MS)
    if (first !== LATE) { first = await within(read, impatient ? STORE_LOOKUP_WAIT_MS : STORE_OP_TIMEOUT_MS) }
    if (first === LATE && impatient) {
        stop.abort()
        first = undefined
    }
    if (first !== LATE) { return first ? {original: first as StoredOriginal} : {fetched: await fetch({deadlineAt})} }

    log.warn({key}, 'store is late, asking the other sources too')
    const fromStore = read.then((original) => original && {original})
    const fromFetch = fetch({deadlineAt, optional: true, signal: stop.signal}).then(async (fetched) => {
        // a dead host may well answer 200 with a page
        const type = await mimeMagic(fetched.res.body)
        return AcceptedContentTypes.includes(type.toLowerCase()) ? {fetched} : undefined
    }).catch((err) => {
        if (!(err instanceof OptionalFetchError)) { log.warn({err: (err as Error).message, key}, 'fetch next to a late store failed') }
        return undefined
    })
    const answer = await Promise.race([fromStore, fromFetch]) || await fromStore || await fromFetch
    stop.abort()
    // a deadline in the past skips the walk that has just failed
    return answer || {fetched: await fetch({deadlineAt: 0})}
}
