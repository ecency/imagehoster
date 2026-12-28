/** Resizing image proxy. */

import {AbstractBlobStore} from 'abstract-blob-store'
import config from 'config'
import {createHash} from 'crypto'
import * as multihash from 'multihashes'
import Sharp from 'sharp'
import type {Metadata} from 'sharp'
import {URL} from 'url'
import {DEFERRED_CACHE_CONTROL, mainProfileVariant} from './avif-repair'
import {AVIF_UPGRADE_FETCH_MS, beginUpgradeFetch, endUpgradeFetch, samePicture} from './avif-upgrade'
import {isArchiveStore, KoaContext, proxyStore, retentionStore, uploadStore} from './common'
import {
    AVIF_OPTIONS,
    EMPTY_IMAGE_URL_PATTERNS,
    applyUrlReplacements,
    FETCH_DEADLINE_MS,
    FETCH_DEFAULT_OPEN_MS,
    FETCH_DEFAULT_READ_MS,
    FETCH_DEFAULT_RESPONSE_MS,
    FETCH_DEFAULT_WALL_MS,
    MAX_CACHED_ORIGINAL_SIZE,
    MAX_INPUT_PIXELS,
    budgetSignal, STORE_OP_TIMEOUT_MS,
} from './constants'
import {APIError} from './error'
import {serveOrBuildFallbackImage} from './fallback'
import {
    avifStandInImage, busyImage, cacheControlFor, derive, etagFor, fallbackImage, FallbackImage, isFallbackImage, passthroughImage, Provenance,
    isRealImage, realImage, ServedImage, storeImage, worstOf,
} from './served-image'
import {renderAnimatedVariant} from './animated'
import {clientGoneSignal, encodeLimitStats, encodeNeedsSlot, isEncodeAborted, isEncodeShed, runEncode} from './encode-limit'
import {fetchImageWithFallbacks, OptionalFetchError} from './fetch-image'
import {captureImageFailure} from './sentry'
import {applyGuardDecision, checkVariantWalk, formatQueryValue, Reservation, settleReservation} from './variant-guard'
import {
    AcceptedContentTypes,
    applyMatchFallbackFormat,
    applyProxyResize,
    assertPublicUrl,
    buildSharpPipeline,
    fetchUrl,
    getDefaultUrlAndParams,
    getImageKey,
    getSharpMetadataWithRetry,
    hasValidInvalidateKey,
    isBlacklistedUrl,
    mimeMagic,
    needsMatchFallback,
    NeedleResponse,
    OutputFormat,
    isInternalProxyUrl,
    isInternalUploadUrl,
    parseProxiedUrl,
    ProxyOptions,
    purgeCache,
    readStream,
    ScalingMode,
    isStoreAbort,
    storeExists,
    storeExistsBounded,
    storeRemove,
    storeStat,
    storeStatBounded,
    isAnimatedSource,
    primaryPageOf,
    streamHeadBounded,
    supportsAvif,
    supportsWebP,
    acceptsAnyImageType
} from './utils'

const MAX_IMAGE_SIZE = Number.parseInt(config.get('max_image_size'))
const DefaultAvatar = config.get('default_avatar') as string

if (!Number.isFinite(MAX_IMAGE_SIZE)) {
    throw new Error('Invalid max image size')
}

/**
 * Whether a freshly fetched original is worth persisting in the proxy cache.
 *
 * Fallback bytes must never be written (they would poison the key), and the
 * upload/esteem-legacy stores are archives we only read from here. Beyond that
 * the original is optional: it exists purely so a later request for a different
 * size or format can re-render without a second upstream fetch, so oversized
 * ones are skipped rather than allowed to dominate the cache (see
 * MAX_CACHED_ORIGINAL_SIZE).
 */
export function shouldCacheOriginal(
    bytes: number,
    opts: {image: {kind: Provenance}, usesUploadStore: boolean, isLegacy: boolean},
    cap: number = MAX_CACHED_ORIGINAL_SIZE,
): boolean {
    if (opts.image.kind === 'fallback' || opts.usesUploadStore || opts.isLegacy) { return false }
    // A cap of 0 means "never cache originals". Checked before the comparison
    // because `0 <= 0` would otherwise let a zero-byte body through.
    if (cap <= 0) { return false }
    return bytes <= MAX_IMAGE_SIZE && bytes <= cap
}


const SERVICE_URL = new URL(config.get('service_url'))

/** How long a client that got the 503 busy answer should wait. */
// 1x1 transparent GIF: the answer to a blur request whose render failed (#60).
const TRANSPARENT_PIXEL_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
const BUSY_RETRY_AFTER_SECONDS = 30

/**
 * Whether an original can stand in for a variant while the encoder is busy.
 * The answer is cached at the CDN, which does not key on Accept, and it reaches
 * every client of that URL, so it must not depend on the requester: only
 * JPEG, PNG and GIF (which every browser decodes), and only up to the size of
 * a cached original, so a heavy download never replaces a thumbnail. A WebP or
 * AVIF original gets the uncacheable 503 instead.
 */
export function canServeUnresized(mime: string, size: number, maxBytes = MAX_CACHED_ORIGINAL_SIZE): boolean {
    if (!(size > 0) || size > maxBytes) { return false }
    switch (mime.toLowerCase()) {
        case 'image/jpeg':
        case 'image/png':
        case 'image/gif':
            return true
        default:
            return false
    }
}
/** A rendered variant is addressed by a key that encodes its inputs, so it never changes. */
const IMMUTABLE_CACHE_CONTROL = 'public,max-age=31536000,immutable'

/**
 * A stored variant the service could never have produced. Output formats are
 * JPEG, PNG, WebP, AVIF or the source's own bytes for `match`, and `match` never
 * keeps HEIF because no browser renders it (see needsMatchFallback); so HEIF under
 * a variant key can only be a raw container stored by the old animated branch.
 */
export function isPoisonedVariant(mimeType: string): boolean {
    const t = mimeType.toLowerCase()
    return t === 'image/heif' || t === 'image/heic'
}

const fromFetch = (result: {res: NeedleResponse, isFallback: boolean}): ServedImage =>
    result.isFallback
        ? fallbackImage(result.res.body, 'every mirror failed, default substituted')
        : realImage(result.res.body)

// Public proxy hosts that old post bodies wrapped around img.esteem.ws URLs
// (e.g. https://steemitimages.com/500x0/https://img.esteem.ws/abc.jpg)
const ESTEEM_WRAP_PREFIX = /^https?:\/\/(?:steemitimages\.com|images\.hive\.blog)\/\d+x\d+\//

/**
 * A src attribute copied out of HTML without decoding gives
 * `?format=match&amp;mode=fit&amp;width=320`, whose keys parse as `amp;mode`
 * and `amp;width`: the options are silently dropped and the request becomes
 * its own cache key for the wrong variant. Returns the query with the `amp;`
 * prefixes removed, or `undefined` when there is nothing to fix.
 *
 * Keys are read the way Koa will read them (percent-decoded), so an encoded
 * prefix such as `amp%3Bmode` is caught too. An escaped pair never adds a
 * second value for a key: a repeated key parses as an array, which
 * parseOptions rejects. An explicit key wins over its escaped twins; among
 * escaped twins alone, the first one wins.
 */
export function unescapeHtmlQuery(querystring: string): string | undefined {
    const pairs = querystring.split('&').filter((pair) => pair !== '').map((pair) => {
        const eq = pair.indexOf('=')
        const rawKey = eq < 0 ? pair : pair.slice(0, eq)
        const decoded = decodeQueryKey(rawKey)
        const key = decoded.replace(/^(amp;)+/, '')
        const escaped = key !== decoded
        // An unescaped pair keeps its original spelling; a repaired one is re-encoded.
        return {pair: escaped ? encodeURIComponent(key) + pair.slice(rawKey.length) : pair, key, escaped}
    })
    if (!pairs.some((p) => p.escaped)) {
        return undefined
    }
    const taken = new Set(pairs.filter((p) => !p.escaped).map((p) => p.key))
    return pairs
        .filter((p) => {
            if (p.key === '') { return false }
            if (!p.escaped) { return true }
            if (taken.has(p.key)) { return false }
            taken.add(p.key)
            return true
        })
        .map((p) => p.pair)
        .join('&')
}

function decodeQueryKey(raw: string): string {
    try {
        return decodeURIComponent(raw.replace(/\+/g, ' '))
    } catch (_e) {
        return raw
    }
}

function parseOptions(query: {[key: string]: any}, acceptHeader: string = ''): ProxyOptions {
    const width = Number.parseInt(query['width']) || undefined
    const height = Number.parseInt(query['height']) || undefined
    const ignorecache = Number.parseInt(query['ignorecache']) || undefined
    const invalidate = Number.parseInt(query['invalidate']) || undefined
    let mode: ScalingMode
    switch (query['mode']) {
        case undefined:
        case 'cover':
            mode = ScalingMode.Cover
            break
        case 'fit':
            mode = ScalingMode.Fit
            break
        default:
            throw new APIError({message: 'Invalid scaling mode', code: APIError.Code.InvalidParam, info: {
                    metadata: 'scaling-failed'
                }})
    }
    let format: OutputFormat
    switch (query['format']) {
        case undefined:
        case 'match':
            // When format is not specified or 'match', use content negotiation via Accept header
            // Prefer AVIF > WebP > Match (original format)
            if (supportsAvif(acceptHeader)) {
                format = OutputFormat.AVIF
            } else if (supportsWebP(acceptHeader)) {
                format = OutputFormat.WEBP
            } else {
                format = OutputFormat.Match
            }
            break
        case 'jpeg':
        case 'jpg':
            format = OutputFormat.JPEG
            break
        case 'png':
            format = OutputFormat.PNG
            break
        case 'webp':
            format = OutputFormat.WEBP
            break
        case 'avif':
            format = OutputFormat.AVIF
            break
        default:
            format = OutputFormat.Match
    }
    const blur = query['blur'] === '1' || query['blur'] === 'true'
    return {width, height, mode, format, ignorecache, invalidate, blur}
}

/**
 * Transcode an already-sized cached Match variant for a client that cannot
 * decode its format. An animated source is handed back as it is (transcoding
 * would drop its frames) and is still the real variant. A failed conversion
 * also hands the cached bytes back, because an image one client cannot render
 * beats a failed request, but as a PASSTHROUGH: those bytes are not what this
 * client asked for, so they must not carry the variant's ETag or its year of
 * freshness, or a conditional request would keep validating them long after
 * the conversion recovers.
 */
async function convertCachedMatchVariant(
    ctx: KoaContext,
    cached: Buffer,
    mimeType: string,
    acceptHeader: string,
    options: ProxyOptions
): Promise<{image: ServedImage, contentType: string}> {
    try {
        const metadata = await Sharp(cached, { limitInputPixels: MAX_INPUT_PIXELS }).metadata()
        if (isAnimatedSource(metadata, mimeType)) {
            return {image: realImage(cached), contentType: mimeType}
        }
        const image = buildSharpPipeline(cached, false, primaryPageOf(metadata))
        const contentType = applyMatchFallbackFormat(image, mimeType, acceptHeader, metadata.hasAlpha)
        const buffer = await runEncode(() => image.toBuffer(), options, clientGoneSignal(ctx))
        ctx.log.debug({ mimeType, contentType }, 'converted cached match variant for client')
        return {image: realImage(buffer), contentType}
    } catch (err) {
        if (isEncodeAborted(err)) {
            throw err
        }
        ctx.log.error({ err, mimeType }, 'failed to convert cached match variant')
        return {image: passthroughImage(cached, 'cached variant conversion failed, stored bytes served'), contentType: mimeType}
    }
}

interface GuardState {
    variantGuard?: {hold: Promise<Reservation | undefined>, stored: boolean, legacy: boolean}
}

interface UpgradeState {
    /** set when the AVIF upgrade gave up: the second run serves the stored WebP */
    avifUpgradeFallback?: boolean
    /** the source this request may fetch again for the AVIF, see avif-upgrade.ts */
    upgradeFetch?: string
}

/** Gives back the upgrade fetch this request claimed, if it did. */
function releaseUpgradeFetch(ctx: KoaContext, sourceFailed: boolean) {
    const state = ctx.state as UpgradeState
    if (state.upgradeFetch === undefined) { return }
    endUpgradeFetch(state.upgradeFetch, sourceFailed)
    state.upgradeFetch = undefined
}

/**
 * Whether a request that negotiated AVIF, with no AVIF variant stored, is to be
 * answered with the WebP variant (#94). AVIF is the costliest encode we run, and
 * many variants are requested once and never again, so the AVIF is made only for
 * a size asked for a second time (its WebP is then stored) with an encode slot
 * free right now. The original comes from a store, or, when none has it (too
 * large to keep, or pruned), from one optional upstream fetch (#96, see
 * avif-upgrade.ts) that leaves the stored WebP as the answer if it fails. An animation, or a
 * source passed through, stored under the WebP key is the final answer: its
 * AVIF render would be the same bytes. Every client that takes AVIF decodes WebP, so the WebP body is
 * safe under the AVIF cache key; it goes out with AVIF_STAND_IN_CACHE_CONTROL so
 * a later request can replace it. Not for an explicit format (the client named
 * it), a size below the encode gate (cheap either way), a blur placeholder, a
 * legacy request (never stored), or an invalidate/ignorecache request (it asked
 * for a fresh render of this variant).
 */
export function webpFirstForAvif(
    input: {negotiated: boolean, options: ProxyOptions, bypassCache: boolean, legacy: boolean, takesWebp: boolean},
): boolean {
    const {negotiated, options, bypassCache, legacy, takesWebp} = input
    // a legacy request is never stored, so it would never get past the WebP
    if (!negotiated || bypassCache || legacy) { return false }
    // the WebP is this client's answer, so it has to name WebP itself
    if (!takesWebp) { return false }
    if (options.format !== OutputFormat.AVIF) { return false }
    // also false for a blur placeholder, which is never gated
    return encodeNeedsSlot(options)
}

/**
 * Whether stored variant bytes are a still WebP, read from the first 21 bytes:
 * RIFF....WEBP, then either a simple VP8/VP8L stream or a VP8X header whose
 * flags byte (offset 20) does not set the animation bit. Anything else (an
 * animated WebP, or a source passed through under the WebP key, such as a GIF)
 * is not, and nothing shorter can be told apart.
 */
export function isStillWebp(head: Buffer): boolean {
    if (head.length < 21) { return false }
    if (head.toString('latin1', 0, 4) !== 'RIFF' || head.toString('latin1', 8, 12) !== 'WEBP') { return false }
    if (head.toString('latin1', 12, 16) !== 'VP8X') { return true }
    return (head[20] & 0x02) === 0
}

/**
 * The AVIF upgrade of a size whose WebP is stored (#94) is optional: whenever it
 * cannot finish (refused by the variant guard, original unreadable or not
 * fetched, encoder taken meanwhile, render not real), the request is answered
 * with the stored WebP instead, never with a placeholder, a wait for an encode
 * slot or a 429. Thrown before anything is sent; proxyHandler runs the request
 * again in stand-in mode. `sourceFailed`: the source is the reason, so fetching
 * it again soon is pointless.
 */
class AvifUpgradeFallback extends Error {
    constructor(readonly reason: string, readonly sourceFailed = false) { super(`AVIF upgrade not done: ${reason}`) }
}

/** Seam for tests: whether the AVIF upgrade may start, see encoderFreeNow. */
export const encoderProbe = {freeNow: () => encoderFreeNow()}

/** An encode slot is free in this worker right now, with nobody waiting for one. */
function encoderFreeNow(): boolean {
    const {active, queued, limit} = encodeLimitStats()
    return queued === 0 && active < limit
}

/**
 * The /p/ route. A variant-guard hold taken during the request is settled here
 * whatever way the request ends (stored, served unstored, thrown).
 */
export async function proxyHandler(ctx: KoaContext) {
    try {
        try {
            await handleProxy(ctx)
        } catch (err) {
            if (!(err instanceof AvifUpgradeFallback)) { throw err }
            ctx.tag({avif_upgrade: err.reason})
            releaseUpgradeFetch(ctx, err.sourceFailed)
            // a guard slot the upgrade took is given back now: the second run may
            // take its own (when the stored WebP went missing meanwhile), and only
            // the hold left in ctx.state is settled below
            const first = (ctx.state as GuardState).variantGuard
            if (first) {
                (ctx.state as GuardState).variantGuard = undefined
                void first.hold.then((r) => settleReservation(ctx, r, false, first.legacy))
            }
            (ctx.state as UpgradeState).avifUpgradeFallback = true
            await handleProxy(ctx)
        }
    } finally {
        releaseUpgradeFetch(ctx, false)
        const vg = (ctx.state as GuardState).variantGuard
        // the hold may resolve only now on a slow ledger; `stored` is final by then
        if (vg) { void vg.hold.then((r) => settleReservation(ctx, r, vg.stored, vg.legacy)) }
    }
}

async function handleProxy(ctx: KoaContext) {
    ctx.tag({handler: 'proxy'})
    // One budget for every upstream fetch this request makes, including the
    // metadata re-walk. It is sized so that the walk, the reserved default-image
    // fetch and the render all fit inside the first-byte timeout the cache in
    // front of this service gives the backend (see FETCH_DEADLINE_MS), so an
    // exhausted chain gets the chance to answer with a placeholder instead of
    // being cut off as a 503.
    const fetchDeadlineAt = Date.now() + FETCH_DEADLINE_MS

    APIError.assert(ctx.method === 'GET', APIError.Code.InvalidMethod)
    APIError.assertParams(ctx.params, ['url'])

    const canonicalQuery = unescapeHtmlQuery(ctx.querystring)
    if (canonicalQuery !== undefined) {
        // Cheap to answer, so cache it long enough to absorb repeats but not
        // immutably: a wrong mapping must stay correctable.
        ctx.status = 301
        ctx.set('Cache-Control', 'public,max-age=2592000')
        ctx.redirect(canonicalQuery ? `${ ctx.path }?${ canonicalQuery }` : ctx.path)
        return
    }

    const acceptHeader = ctx.get('accept') || ''
    const isLegacy = ctx.query['_src'] === 'legacy'
    const options = parseOptions(ctx.query, acceptHeader)
    // `ignorecache` forces the same expensive path as `invalidate` (skip the stored
    // variant and original, re-fetch upstream, re-decode, re-encode) but was
    // historically unauthenticated, so any anonymous caller could turn one cheap
    // cache hit into a full miss plus a mirror-chain walk. Honour it only for a
    // caller holding the invalidate token; otherwise treat it as absent, so the
    // request resumes normal cache handling. That is not a guaranteed cache hit:
    // a genuine miss still fetches and renders, and Varnish passes these to the
    // backend either way. What it removes is the ability to force a miss on a
    // variant that IS cached. Neutralised rather than rejected so a stray benign
    // caller still gets its image.
    if (options.ignorecache && !hasValidInvalidateKey(ctx)) {
        ctx.log.warn({url: ctx.params.url}, 'ignoring unauthenticated ignorecache')
        options.ignorecache = undefined
    }
    const shouldBypassCache = !!(options.ignorecache || options.invalidate)
    if (options.invalidate) {
        APIError.assert(
            hasValidInvalidateKey(ctx),
            { code: APIError.Code.Deplorable, message: 'Forbidden: invalid invalidate key' }
        )
    }
    const cleanUrl = ctx.params.url.replace(/\.(webp|png)$/, '')
    const proxyRequestPurgeUrls = (() => {
        const purgeUrl = new URL(ctx.request.url, SERVICE_URL.origin)
        purgeUrl.searchParams.delete('invalidate')
        purgeUrl.searchParams.delete('ignorecache')
        const urls = new Set<string>([purgeUrl.toString()])
        for (const suffix of ['', '.png', '.webp']) {
            purgeUrl.pathname = `/p/${cleanUrl}${suffix}`
            urls.add(purgeUrl.toString())
        }
        return [...urls]
    })()
    let url = parseProxiedUrl(cleanUrl)
    let urlParams = cleanUrl
    // Set when the request itself is answered with the default image (a blocked
    // source): every byte fetched from here on stands in for what was asked
    let substitution: FallbackImage<null> | undefined

    // resolve double proxied images
    while (isInternalProxyUrl(url)) {
        const cleanUrl2 = url.pathname.slice(3).replace(/\.(webp|png)$/, '')
        url = parseProxiedUrl(cleanUrl2)
    }

    // Validate dimensions
    if (options.width !== undefined) {
        APIError.assert(Number.isFinite(options.width), 'Invalid width')
        APIError.assert(options.width >= 0, 'Width must be non-negative')
    }
    if (options.height !== undefined) {
        APIError.assert(Number.isFinite(options.height), 'Invalid height')
        APIError.assert(options.height >= 0, 'Height must be non-negative')
    }

    // Dimension handling:
    // - 0x0 = proxy without resizing (passthrough)
    // - 500x0 = resize to width 500, height auto (maintain aspect ratio)
    // - 0x500 = resize to height 500, width auto (maintain aspect ratio)
    // - 500x300 = resize to exact dimensions

    // cache all proxy requests for a minimum 10 minutes, including failures
    ctx.set('Cache-Control', 'public,max-age=600')

    let urlString = url.toString()

    if (options.ignorecache || options.invalidate) {
        const normalizedSourceUrl = new URL(urlString)
        normalizedSourceUrl.searchParams.delete('ignorecache')
        normalizedSourceUrl.searchParams.delete('invalidate')
        url = normalizedSourceUrl
    }
    urlString = url.toString()
    ctx.tag({ normalizedUrl: urlString })

    // Check if URL/domain is in blocklist or is exactly the empty 0x0 URL (not URLs that start with it)
    if (isBlacklistedUrl(urlString)) {
        ({ url, urlParams } = getDefaultUrlAndParams())
        substitution = fallbackImage(null, 'blocked source, default substituted')
        ctx.log.error({ urlString }, 'Falling back to default image due to blacklist or 0x0 URL')
    }

    // Handle URLs that start with 0x0/ but have additional content (like proxied URLs)
    const matchedEmptyImagePrefix = EMPTY_IMAGE_URL_PATTERNS.find(
        (pattern) => pattern.endsWith('/') && urlString.startsWith(pattern)
    )
    if (matchedEmptyImagePrefix) {
        // Extract the actual URL after the prefix
        const actualUrl = urlString.substring(matchedEmptyImagePrefix.length)
        if (actualUrl && actualUrl.length > 0) {
            try {
                url = new URL(actualUrl)
                urlString = url.toString()
                ctx.log.debug({ originalUrl: urlString, extractedUrl: actualUrl }, 'Extracted URL from 0x0 prefix')
            } catch (err) {
                ctx.log.error({ err, originalUrl: urlString }, 'Failed to parse URL after 0x0 prefix')
            }
        }
    }
    urlString = url.toString()
    urlString = applyUrlReplacements(urlString)
    url = new URL(urlString)
    // Re-check after the 0x0-prefix extraction and URL replacements above: the
    // effective source can differ from the URL checked initially (a blocked
    // source nested inside an allowed proxy URL), and the extraction can even
    // overwrite the default-image substitution the first check made
    if (isBlacklistedUrl(urlString)) {
        ({ url, urlParams } = getDefaultUrlAndParams())
        urlString = url.toString()
        substitution = fallbackImage(null, 'blocked source, default substituted')
        ctx.log.error({ urlString }, 'Falling back to default image due to blacklist after URL normalization')
    }
    // img.esteem.ws is gone and its mirrors no longer have these images; surviving
    // originals were preserved in the upload store, keyed by the historically
    // rewritten URL (steemitimages.com/0x0/<url>). Unwrap public-proxy prefixes
    // first so every request form of an esteem image resolves to that same key.
    const isEsteemHost = (s: string) =>
        s.includes('://img.esteem.ws/') || s.includes('://img.esteem.app/')
    while (ESTEEM_WRAP_PREFIX.test(urlString) && isEsteemHost(urlString)) {
        urlString = urlString.replace(ESTEEM_WRAP_PREFIX, '')
        url = new URL(urlString)
    }
    // only esteem.ws was historically rewritten before hashing — keep that
    // rewrite so its keys stay stable; esteem.app keys are the raw URL hash
    // (rescued .app originals are served via the upload-store archive lookup)
    const isEsteemLegacy = urlString.includes('://img.esteem.ws/')
    if (isEsteemLegacy) {
        urlString = `https://steemitimages.com/0x0/${urlString}`
    }
    if (process.env.NODE_ENV !== 'test') {
        assertPublicUrl(url)
    }

    // where the original image is/will be stored
    let origStore: AbstractBlobStore
    let origKey: string
    let contentType: string
    ctx.originalUrl = urlString
    const origIsUpload = isInternalUploadUrl(url)
    // esteem-legacy originals live in the upload store; treat that store as
    // read-only here (never overwritten by fetches, never removed by invalidate)
    const usesUploadStore = origIsUpload || isEsteemLegacy
    ctx.tag({is_upload: origIsUpload})
    if (isEsteemLegacy) { ctx.tag({esteem_legacy: true}) }
    if (origIsUpload) {
        // if we are proxying our or own image, use the uploadStore directly
        // to avoid storing two copies of the same data
        origStore = uploadStore
        origKey = url.pathname.slice(1).split('/')[0]
    } else {
        const urlHash = createHash('sha1')
            .update(urlString)
            .digest()
        origStore = isEsteemLegacy ? uploadStore : proxyStore
        origKey = 'U' + multihash.toB58String(
            multihash.encode(urlHash, 'sha1')
        )
    }
    let imageKey = getImageKey(origKey, options)
    const negotiated = ctx.query['format'] === undefined || ctx.query['format'] === 'match'
    // the WebP an AVIF client may have been answered with (#94)
    const webpSiblingKey = negotiated && options.format === OutputFormat.AVIF
        ? getImageKey(origKey, {...options, format: OutputFormat.WEBP}) : undefined
    // No validator yet: a real variant's ETag is derived from its stored bytes
    // (see realEtag), so it is set once those are in hand, on a hit or a render
    ctx.tag({imageKey})
    if (options.invalidate) {
        // Purge CDN first (fire-and-forget)
        purgeCache(proxyRequestPurgeUrls)
        ctx.tag({ invalidate: true })
        // Delete only the specific requested variant and the original — no directory scan
        try {
            await storeRemove(proxyStore, imageKey)
            ctx.log.debug({ imageKey }, 'removed resized imageKey due to invalidate')
        } catch (_e) { /* may not exist */ }
        if (webpSiblingKey) {
            try { await storeRemove(proxyStore, webpSiblingKey) } catch (_e) { /* may not exist */ }
        }
        if (!usesUploadStore) {
            try {
                await storeRemove(origStore, origKey)
                ctx.log.debug({ image: origKey }, 'removed original due to invalidate')
            } catch (_e) { /* may not exist */ }
        }
    }
    // ctx.fresh only consults the conditional headers once the status is
    // 2xx/304, and Koa's default is 404 at this point, so without an explicit
    // 200 the revalidation branch inside the cache-hit block could never fire.
    // The 304 itself is answered only once a stored variant has been inspected
    // and found healthy, see below: a validator alone does not prove the bytes
    // behind it are the ones this service would render today.
    ctx.status = 200
    // Every store call before the upstream fetch, this first variant lookup
    // included, is bounded and charged to the same request budget the fetch
    // uses: a stalled store used to eat the whole budget here, so the walk
    // started with nothing left (see #44). A stall reads as a miss.
    const storeSignal = () => budgetSignal(fetchDeadlineAt, STORE_OP_TIMEOUT_MS)
    // check if we already have a converted image for a requested key
    let cachedVariant: {head: Buffer, stream: NodeJS.ReadableStream} | undefined
    // the store's own stream, kept so a branch that abandons the hit (304, repair)
    // can release the file handle rather than leave an unconsumed pipe behind
    let cachedInput: NodeJS.ReadableStream | undefined
    let variantStat: {exists: boolean, size?: number} = (!options.ignorecache && !options.invalidate)
        ? await storeStatBounded(proxyStore, imageKey, storeSignal(), ctx.log, 'variant') : {exists: false}
    // WebP first (#94): a negotiated AVIF variant that is not stored is answered
    // with the WebP variant, rendered now if need be, short-lived, so the AVIF
    // encode is spent only on sizes that are asked for again. See webpFirstForAvif.
    // the render path reads the original from these stores, in this order, before
    // it would fetch upstream (see "check if we have the original" below)
    const originalAtHand = async () =>
        await storeExistsBounded(origStore, origKey, storeSignal(), ctx.log, 'original')
        || (!usesUploadStore && await storeExistsBounded(uploadStore, origKey, storeSignal(), ctx.log, 'rescued original'))
        || (!!retentionStore && await storeExistsBounded(retentionStore, origKey, storeSignal(), ctx.log, 'retention original'))
    const readStoredWebp = async () => {
        const signal = storeSignal()
        try {
            return await readStream(proxyStore.createReadStream({ key: webpSiblingKey, signal } as any), signal)
        } catch (err) {
            ctx.log.warn({ err: (err as Error).message, imageKey: webpSiblingKey }, 'stored WebP read failed')
            return undefined
        }
    }
    let avifStandIn = false
    let avifUpgrade = false
    if (!variantStat.exists && webpSiblingKey && webpFirstForAvif({
        negotiated, options, bypassCache: shouldBypassCache, legacy: isLegacy, takesWebp: supportsWebP(acceptHeader),
    })) {
        const webpStat = await storeStatBounded(proxyStore, webpSiblingKey, storeSignal(), ctx.log, 'variant')
        let decision: 'render-webp' | 'stored-webp' | 'stored-final' | 'render-avif' = 'render-webp'
        // the stored WebP is read once: its head decides, and the same stream
        // answers the request when it is the answer
        let sibling: {head: Buffer, stream: NodeJS.ReadableStream} | undefined
        let siblingInput: NodeJS.ReadableStream | undefined
        if (webpStat.exists) {
            decision = 'stored-webp'
            const headSignal = storeSignal()
            siblingInput = proxyStore.createReadStream({ key: webpSiblingKey, signal: headSignal } as any)
            try {
                sibling = await streamHeadBounded(siblingInput, 16384, headSignal)
            } catch (err) {
                ctx.log.warn({ err: (err as Error).message, imageKey: webpSiblingKey }, 'stored WebP read failed')
            }
            const upgradeGaveUp = !!(ctx.state as UpgradeState).avifUpgradeFallback
            if (sibling && !isStillWebp(sibling.head)) {
                decision = 'stored-final'
            } else if (sibling && !upgradeGaveUp && encoderProbe.freeNow()) {
                if (await originalAtHand()) {
                    decision = 'render-avif'
                } else if (!usesUploadStore && !substitution && beginUpgradeFetch(origKey)) {
                    // too large to store, or pruned: worth one optional fetch (#96)
                    (ctx.state as UpgradeState).upgradeFetch = origKey
                    decision = 'render-avif'
                }
            }
        }
        if (decision === 'render-avif') {
            avifUpgrade = true
            const s = sibling && sibling.stream as any
            if (s && s.destroy) { s.destroy() }
            if (siblingInput && (siblingInput as any).destroy) { (siblingInput as any).destroy() }
        } else {
            avifStandIn = decision !== 'stored-final'
            options.format = OutputFormat.WEBP
            imageKey = webpSiblingKey
            variantStat = webpStat
            cachedVariant = sibling
            cachedInput = sibling ? siblingInput : undefined
            ctx.tag({imageKey})
        }
        ctx.tag({avif_stand_in: decision})
    }
    if (variantStat.exists && !cachedVariant) {
        const headSignal = storeSignal()
        cachedInput = proxyStore.createReadStream({ key: imageKey, signal: headSignal } as any)
        try {
            cachedVariant = await streamHeadBounded(cachedInput, 16384, headSignal)
        } catch (err) {
            ctx.log.warn({ err: (err as Error).message, imageKey }, isStoreAbort(err)
                ? 'cached variant read timed out, treating as a miss'
                : 'cached variant read failed, treating as a miss')
        }
    }
    // A High profile (4:4:4) AVIF stored before AVIF_OPTIONS is converted from its
    // own bytes and written back; see avif-repair.ts. Not for a match hit this
    // client cannot take as AVIF: the match fallback below converts the stored
    // bytes to a format it can, and an AVIF repair first would be wasted. A legacy
    // request is served the conversion but never stores it.
    let variantSize = variantStat.size
    let repairDeferred = false
    if (cachedVariant && !(options.format === OutputFormat.Match && needsMatchFallback('image/avif', acceptHeader))) {
        const main = await mainProfileVariant(ctx, proxyStore, imageKey, cachedVariant, storeSignal, cachedInput,
            {storedSize: variantStat.size, persist: !isLegacy})
        cachedVariant = main && main.variant
        if (main && main.size >= 0) { variantSize = main.size }
        repairDeferred = !!main && main.deferred
    }
    if (cachedVariant) {
        ctx.tag({store: 'resized'})
        ctx.log.debug('streaming %s from store', imageKey)
        const {head, stream} = cachedVariant
        const file = stream as NodeJS.ReadableStream & {destroy: () => void}
        const abandonHit = () => {
            file.destroy()
            if (cachedInput && (cachedInput as any).destroy) { (cachedInput as any).destroy() }
        }
        file.on('error', async (err) => {
            ctx.log.error({ err, imageKey }, 'unable to read')
            try {
                await storeRemove(proxyStore, imageKey)
                ctx.log.debug({ image: imageKey }, 'removed resized imageKey file')
            } catch (err) {
                ctx.log.error({ err, imageKey }, 'unable to remove onerror')
            }
            file.destroy()
            ctx.res.writeHead(500, 'Internal Error')
            ctx.res.end()
        })
        const mimeType = await mimeMagic(head)
        if (isPoisonedVariant(mimeType)) {
            // The service never renders to HEIF, so a stored HEIF under a variant
            // key is a raw container written back when a multi-image HEIC was
            // mistaken for an animation (#43): unresized, and for most clients
            // undisplayable. Drop it and take the miss path, which re-renders from
            // the original or refetches; the repaired variant is stored on the way.
            ctx.tag({repaired_variant: true})
            ctx.log.warn({ imageKey, mimeType }, 'stored variant is a raw HEIF container, discarding and re-rendering')
            abandonHit()
            try { await storeRemove(proxyStore, imageKey) } catch (_e) { /* best effort */ }
        } else {
        // A 304 is a promise that the client's copy is what this key renders to,
        // and it is made only here, with a healthy stored variant in hand. Before
        // this point a client could present the validator of a raw container the
        // old animated branch stored (#43) and be told to keep it. Without a
        // stored variant the request renders and answers 200 instead, so the
        // client replaces whatever it held. The ETag set earlier is the REAL
        // variant's: a placeholder never shares it (see etagFor), and a
        // substituted request derives its key from the default image, so a
        // client's copy of a blocked source cannot match; the guard is belt and
        // braces.
        // The validator names the stored bytes, so a client holding a copy the
        // repair replaced presents a different one and is not told to keep it
        ctx.set('ETag', etagFor(realImage(head), imageKey, head, variantSize))
        // a 304 for the WebP stand-in renews it for the stand-in's lifetime only
        if (avifStandIn) { ctx.set('Cache-Control', cacheControlFor(avifStandInImage(head), IMMUTABLE_CACHE_CONTROL)) }
        // a put-off repair is never confirmed: the client's copy may be the High
        // profile bytes a later request replaces
        if (ctx.fresh && !shouldBypassCache && !substitution && !repairDeferred) {
            abandonHit()
            ctx.status = 304
            return
        }
        // Match variants are one bucket for every client that negotiated neither
        // AVIF nor WebP, so a stored AVIF/HEIF passthrough can be undecodable for
        // the client asking now. Convert the cached bytes rather than falling
        // through to the origin: the variant is already sized, and the original
        // may have been pruned or its remote host may be down.
        // The store only ever holds real variants (storeImage refuses the rest),
        // so a hit is real unless this whole request was substituted: a cached
        // variant of the DEFAULT image standing in for a blocked source must not
        // ship the immutable 1y header or the real ETag, or it would freeze the
        // placeholder at the edge long after the block is lifted. A conversion
        // for the client's Accept can also fail and hand the stored bytes back
        // as a passthrough, so the value, and the headers derived from it, are
        // settled only after that step has had its say.
        let served: ServedImage<NodeJS.ReadableStream | Buffer>
        let servedType = mimeType
        if (options.format === OutputFormat.Match && needsMatchFallback(mimeType, acceptHeader)) {
            ctx.tag({match_fallback: true})
            const cached = await readStream(stream)
            const converted = await convertCachedMatchVariant(ctx, cached, mimeType, acceptHeader, options)
            served = worstOf(converted.image, substitution)
            servedType = converted.contentType
        } else {
            served = worstOf(avifStandIn ? avifStandInImage(stream) : realImage(stream), substitution)
        }
        ctx.set('Content-Type', servedType)
        ctx.set('Vary', 'Accept')
        // A High profile AVIF served as stored stays out of every cache: an edge
        // refill (after a purge, or a first hit) would keep it a year
        ctx.set('Cache-Control', repairDeferred ? DEFERRED_CACHE_CONTROL
            : cacheControlFor(served, IMMUTABLE_CACHE_CONTROL))
        ctx.set('ETag', etagFor(served, imageKey, head, variantSize))
        ctx.body = served.bytes
        return
        } // end healthy cached variant
    }

    // Past this point the variant has to be rendered. A client walking every
    // srcset variant of the same image is held to a few renders; see
    // variant-guard.ts. Cache hits above never reach this.
    const guard = await checkVariantWalk(ctx, {
        variant: {
            format: formatQueryValue(OutputFormat[options.format]),
            mode: options.mode === ScalingMode.Fit ? 'fit' : 'cover',
            width: options.width,
            height: options.height,
        },
        sourceKey: origKey,
        blur: options.blur,
        // a blocked source is answered with the default image, which is not this source's render
        skip: shouldBypassCache || !!substitution,
        legacy: isLegacy,
    })
    if (avifUpgrade && guard.action !== 'allow') { throw new AvifUpgradeFallback('variant guard') }
    if (applyGuardDecision(ctx, guard)) {
        return
    }
    if (guard.action === 'allow' && guard.hold) {
        (ctx.state as GuardState).variantGuard = {hold: guard.hold, stored: false, legacy: isLegacy}
    }

    // check if we have the original
    let origin: ServedImage
    let origFromCache = false
    // esteem-legacy originals are authoritative and unrefetchable: ignorecache/
    // invalidate still re-derives variants but never bypasses the stored original
    const bypassStoredOriginal = (options.ignorecache || options.invalidate) && !isEsteemLegacy
    // Rescued dead-origin originals are archived in the upload store under the
    // same derived key. The archive is an origin, not a cache: it is consulted
    // whenever the proxy-store original is absent or bypassed, and cache-bypass
    // flags never skip it (there is no live origin to refetch from).
    let servingStore = origStore
    let haveOriginal = await storeExistsBounded(origStore, origKey, storeSignal(), ctx.log, 'original') && !bypassStoredOriginal
    if (!haveOriginal && !usesUploadStore
        && await storeExistsBounded(uploadStore, origKey, storeSignal(), ctx.log, 'rescued original')) {
        servingStore = uploadStore
        haveOriginal = true
        ctx.tag({rescued_original: true})
    }
    // Retention archive: same contract as the upload store above — an origin,
    // not a cache — for originals migrated off local disk. A backend outage here
    // must not fail the request: fall through to the normal fetch path.
    if (!haveOriginal && retentionStore
        && await storeExistsBounded(retentionStore, origKey, storeSignal(), ctx.log, 'retention original')) {
        servingStore = retentionStore
        haveOriginal = true
        ctx.tag({retention_original: true})
    }
    if (haveOriginal) {
        origFromCache = true
        ctx.tag({store: 'original'})
        let res: NeedleResponse
        try {
            const readSignal = storeSignal()
            origin = worstOf(realImage(await readStream(
                servingStore.createReadStream({ key: origKey, signal: readSignal } as any), readSignal)), substitution)
            contentType = await mimeMagic(origin.bytes)
            // Validate stored data is actually an image — stale error pages or
            // truncated responses may have been cached by a previous request
            if (!AcceptedContentTypes.includes(contentType.toLowerCase())) {
                ctx.log.warn({ contentType, origKey, urlString }, 'stored original has invalid content type')
                // Archive stores (uploads, retention) hold irreplaceable originals —
                // never delete from them here
                if (!isArchiveStore(servingStore)) {
                    try { await storeRemove(servingStore, origKey) } catch (_e) { /* best effort */ }
                }
                throw new Error('Invalid stored content type: ' + contentType)
            }
        } catch (err) {
            if (avifUpgrade) { throw new AvifUpgradeFallback('stored original unreadable') }
            ctx.tag({url: urlString})
            ctx.log.error({ err, urlString }, 'storeExist read / mimeMagic failed')
            const result = await fetchImageWithFallbacks(
                urlString,
                urlParams,
                'EcencyProxy/1.0 (+https://github.com/ecency)',
                DefaultAvatar,
                ctx.log,
                { skipNegativeCache: !!options.invalidate, deadlineAt: fetchDeadlineAt }
            )
            res = result.res
            origin = worstOf(fromFetch(result), substitution)
            if (shouldCacheOriginal(res.body.length, {image: origin, usesUploadStore, isLegacy})) {
                ctx.log.debug('storing original readStream catch %s', origKey)
                try {
                    await storeImage(origStore, origKey, origin, storeSignal())
                } catch (err) {
                    ctx.log.error({ err, origKey }, 'failed to store original proxy image (readStream catch)')
                    // Continue serving - storage failure shouldn't block response
                }
            } else {
                ctx.log.debug('not-storing original %s (upload=%s, kind=%s, legacy=%s, bytes=%d, cap=%d)',
                    origKey, usesUploadStore, origin.kind, isLegacy, res.body.length, MAX_CACHED_ORIGINAL_SIZE)
            }
            contentType = await mimeMagic(origin.bytes)
        }
    } else {
        // gone since the check above, with no fetch claimed for it
        if (avifUpgrade && (ctx.state as UpgradeState).upgradeFetch === undefined) {
            throw new AvifUpgradeFallback('original not at hand')
        }
        ctx.tag({ store: 'fetch' })

        let res: NeedleResponse
        try {
            const result = await fetchImageWithFallbacks(
                urlString,
                urlParams,
                'EcencyProxy/1.0 (+https://github.com/ecency)',
                DefaultAvatar,
                ctx.log,
                {
                    skipNegativeCache: !!options.invalidate,
                    deadlineAt: avifUpgrade ? Math.min(fetchDeadlineAt, Date.now() + AVIF_UPGRADE_FETCH_MS) : fetchDeadlineAt,
                    optional: avifUpgrade,
                }
            )
            res = result.res
            origin = worstOf(fromFetch(result), substitution)
        } catch (err) {
            if (avifUpgrade) {
                // a URL skipped as recently dead cost nothing and says nothing new
                throw new AvifUpgradeFallback('original not fetched', !(err instanceof OptionalFetchError) || err.attempted)
            }
            ctx.log.error({ err, urlString }, 'fetchImageWithFallbacks failed')
            captureImageFailure('all_fallbacks_failed', ctx, { urlString, error: String(err) })
            throw new APIError({ code: APIError.Code.InvalidImage, info: { fallback: 'true' } })
        }

        contentType = await mimeMagic(origin.bytes)
        contentType = contentType.toLowerCase()

        if (!AcceptedContentTypes.includes(contentType)) {
            if (avifUpgrade) { throw new AvifUpgradeFallback('fetched original is not an image', true) }
            ctx.log.error({ url: urlString, type: contentType }, 'Unsupported content type, defaulted')
            captureImageFailure('unsupported_content_type', ctx, { urlString, contentType })
            // needle leaves response/read timeouts disabled by default, so this
            // could hang indefinitely, and it loops back through this service's own
            // edge stack to fetch it.
            const fallbackRes = await fetchUrl(DefaultAvatar, {
                parse_response: false,
                follow_max: 3,
                user_agent: 'EcencyProxy/1.0',
                open_timeout: FETCH_DEFAULT_OPEN_MS,
                response_timeout: FETCH_DEFAULT_RESPONSE_MS,
                read_timeout: FETCH_DEFAULT_READ_MS,
                signal: AbortSignal.timeout(FETCH_DEFAULT_WALL_MS),
            } as any)
            return await serveOrBuildFallbackImage(ctx, fallbackRes.body, {
                width: options.width, height: options.height, mode: options.mode, format: options.format,
            }, imageKey, `unsupported content type ${ contentType }, default rendered`)
        }

        APIError.assert(Buffer.isBuffer(origin.bytes), APIError.Code.InvalidImage)

        // an upgrade keeps only its AVIF: these bytes are not proven decodable yet,
        // and stored they would replace what other sizes would fetch
        if (!avifUpgrade && shouldCacheOriginal(res.body.length, {image: origin, usesUploadStore, isLegacy})) {
            ctx.log.debug('storing original image %s', origKey)
            try {
                await storeImage(origStore, origKey, origin, storeSignal())
            } catch (err) {
                ctx.log.error({ err, origKey }, 'failed to store original proxy image')
                // Continue serving - storage failure shouldn't block response
            }
        } else {
            ctx.log.debug('not-storing original %s (upload=%s, kind=%s, legacy=%s, bytes=%d, cap=%d)',
                origKey, usesUploadStore, origin.kind, isLegacy, res.body.length, MAX_CACHED_ORIGINAL_SIZE)
        }
    }

    // What goes out: a render of the origin (same provenance), or, when Sharp
    // cannot process the source, the origin's own bytes as a passthrough. The
    // value decides storage, Cache-Control and ETag below.
    let rendered: ServedImage
    let isAnimated = contentType === 'image/gif' || contentType === 'image/apng'
    if (contentType.indexOf('video') > -1) {
        rendered = origin
    } else {

        let metadata: Metadata
        if (avifUpgrade) {
            // the retry below re-walks the mirrors, which the upgrade never does
            try {
                await Sharp(origin.bytes, {failOn: 'none', limitInputPixels: MAX_INPUT_PIXELS}).metadata()
            } catch (_err) {
                throw new AvifUpgradeFallback('original undecodable', true)
            }
        }
        try {
            const metaResult = await getSharpMetadataWithRetry(
                origin.bytes,
                urlString,
                urlParams,
                'EcencyProxy/1.0 (+https://github.com/ecency)',
                DefaultAvatar,
                ctx.log,
                fetchDeadlineAt
            )
            metadata = metaResult.metadata
            // The retry may have swapped the bytes for the default image; the
            // provenance travels with them from here on
            origin = metaResult.isFallback
                ? fallbackImage(metaResult.buffer, 'source unreadable, default substituted')
                : derive(origin, metaResult.buffer)
            contentType = await mimeMagic(origin.bytes)
            // Only formats that can animate may say so through their page count;
            // a HEIF with an auxiliary image is a still, see isAnimatedSource
            isAnimated = isAnimatedSource(metadata, contentType)
        } catch (err) {
            ctx.log.error({ url: urlString, key: imageKey }, 'getSharpMetadataWithRetry failed')
            captureImageFailure('metadata_extraction_failed', ctx, { urlString, imageKey, origFromCache, error: String(err) })
            if (origFromCache) {
                // Archive stores (uploads, retention) hold irreplaceable originals —
                // never delete from them here either
                if (!isArchiveStore(servingStore)) {
                    ctx.log.warn({ origKey }, 'purging corrupt cached original after metadata failure')
                    try { await storeRemove(servingStore, origKey) } catch (_e) { /* best effort */ }
                }
                const fallbackRes = await fetchUrl(DefaultAvatar, {
                    parse_response: false, follow_max: 3, user_agent: 'EcencyProxy/1.0',
                    open_timeout: FETCH_DEFAULT_OPEN_MS,
                    response_timeout: FETCH_DEFAULT_RESPONSE_MS,
                    read_timeout: FETCH_DEFAULT_READ_MS,
                    signal: AbortSignal.timeout(FETCH_DEFAULT_WALL_MS),
                } as any)
                return await serveOrBuildFallbackImage(ctx, fallbackRes.body, {
                    width: options.width, height: options.height, mode: options.mode, format: options.format,
                }, imageKey, 'stored original unreadable, default rendered')
            }
            throw new APIError({ cause: err, code: APIError.Code.InvalidImage, info: { url: urlString, key: imageKey,
                    metadata: 'fallback-failed' } })
        }
        // an animation has no AVIF, and its render would wait for an encode slot
        if (avifUpgrade && isAnimated) { throw new AvifUpgradeFallback('original is an animation', true) }
        if (avifUpgrade && !(metadata.width && metadata.height)) { throw new AvifUpgradeFallback('original has no size', true) }
        APIError.assert(metadata.width && metadata.height, APIError.Code.InvalidImage)

        // Animated sources (GIF, animated WebP, APNG) are re-rendered by a path of
        // their own, which keeps every frame or hands the source back untouched
        // (see animated.ts). A blur placeholder is not an animation: it is a ~20px
        // LQIP, so it is rendered from the first frame below rather than decoding
        // every frame to squash them into one.
        let animatedRender: {buffer: Buffer, contentType: string} | undefined
        // A render that THREW is not a passthrough decision: it may be transient,
        // and storing the source under this variant's key would freeze the
        // unresized original there for every later request.
        let animatedRenderFailed = false
        if (isAnimated && !options.blur && !isLegacy) {
            animatedRender = await renderAnimatedVariant({
                bytes: origin.bytes,
                metadata,
                options,
                acceptHeader,
                // {animated: true}: this encode walks every frame, so it must queue
                // even at thumbnail sizes, which the size-based gate would wave through.
                encode: (image) =>
                    runEncode(() => image.toBuffer(), {...options, animated: true}, clientGoneSignal(ctx)),
                log: ctx.log,
                onFramesDropped: (info) => captureImageFailure('animated_frames_dropped', ctx,
                    { urlString, imageKey, ...info }),
                onRenderFailed: () => { animatedRenderFailed = true },
            })
        }
        const clientRefusesWebp =
            !supportsWebP(acceptHeader) && !acceptsAnyImageType(acceptHeader)

        if (animatedRender && animatedRender.contentType === 'image/webp' && clientRefusesWebp) {
            // The variant for this key is WebP (its options negotiated or asked for
            // it), but THIS client enumerated the image types it reads and WebP was
            // not among them — an AVIF-only Accept, say. Hand it the source, which
            // every client can read, and do not store those bytes: the WebP variant
            // stays correct for the clients the key belongs to.
            //
            // `*/*` and `image/*` are NOT this case: a client that names no image
            // type told us nothing, so it keeps the smaller WebP.
            ctx.tag({animated: 'source-for-client-without-webp'})
            rendered = passthroughImage(origin.bytes, 'client does not accept the animated variant format')
        } else if (animatedRender) {
            ctx.tag({animated: animatedRender.contentType})
            rendered = derive(origin, animatedRender.buffer)
            contentType = animatedRender.contentType
        } else if (animatedRenderFailed) {
            // Serve the animation, but never as this key's variant: the next
            // request has to be free to try the encode again.
            ctx.tag({animated: 'render-failed'})
            rendered = passthroughImage(origin.bytes, 'animated render failed, source served uncached')
        } else if (isAnimated && !options.blur) {
            // Nothing safe or worthwhile to render: a deliberate passthrough of the
            // animation, and a real variant for this key, so every request for it
            // gets these same bytes. Legacy requests are never stored, so they are
            // never re-rendered either: the encode would be repeated per request.
            ctx.tag({animated: 'passthrough'})
            rendered = origin
        } else {
        // Reaching here with an animated source means a blur placeholder, which is
        // rendered from the first frame: `animated` stays false, so libvips decodes
        // one page instead of the whole roll.
        const image = buildSharpPipeline(origin.bytes, false, primaryPageOf(metadata))

        applyProxyResize(image, metadata, options)

        switch (options.format) {
            case OutputFormat.Match:
                // Match hands back the original bytes, which only works if the
                // client can decode the source format — see applyMatchFallbackFormat
                contentType = applyMatchFallbackFormat(image, contentType, acceptHeader, metadata.hasAlpha)
                break
            case OutputFormat.JPEG:
                // JPEG has no alpha, and libvips composites it onto black
                if (metadata.hasAlpha) {
                    image.flatten({background: '#ffffff'})
                }
                image.jpeg({force: true})
                contentType = 'image/jpeg'
                break
            case OutputFormat.PNG:
                image.png({force: true})
                contentType = 'image/png'
                break
            case OutputFormat.WEBP:
                contentType = 'image/webp'
                image.webp({quality: 80, alphaQuality: 80, force: true})
                break
            case OutputFormat.AVIF:
                contentType = 'image/avif'
                image.avif(AVIF_OPTIONS)
                break
            default:
                break
        }

        // Blur placeholder: tiny ~20px wide JPEG for LQIP
        if (options.blur) {
            image.resize(20, undefined, { fit: 'inside' }).blur(2).jpeg({ quality: 15, force: true })
            contentType = 'image/jpeg'
        }

        try {
            rendered = derive(origin, await runEncode(() => image.toBuffer(), options, clientGoneSignal(ctx),
                // the AVIF upgrade never waits for a slot: the stored WebP answers instead
                {shedWhenBusy: true, queueLimit: avifUpgrade ? 0 : undefined}))
        } catch (err) {
            if (isEncodeShed(err) && avifUpgrade) { throw new AvifUpgradeFallback('encoder busy') }
            if (isEncodeShed(err)) {
                // The encode queue is full: nothing ran. Answer at once rather than
                // queue work the cache in front of us would time out on.
                const mime = await mimeMagic(origin.bytes)
                if (!canServeUnresized(mime, origin.bytes.length)) {
                    ctx.tag({encode_shed: 'busy'})
                    ctx.remove('ETag')
                    ctx.remove('Last-Modified')
                    ctx.set('Cache-Control', 'no-store')
                    ctx.set('Retry-After', String(BUSY_RETRY_AFTER_SECONDS))
                    ctx.status = 503
                    ctx.body = 'Image service busy, retry shortly'
                    return
                }
                ctx.tag({encode_shed: 'original'})
                rendered = isFallbackImage(origin) ? origin : busyImage(origin.bytes, 'encoder busy, original served unresized')
                contentType = mime
            } else {
                if (isEncodeAborted(err)) {
                    // The client gave up while we were queued. Nothing failed, and
                    // there is no socket left to serve the fallback bytes to, so do
                    // not walk the recovery path or report it as a Sharp failure.
                    ctx.log.debug({ urlString, imageKey }, 'encode abandoned, client gone')
                    throw err
                }
                // the stored WebP answers a failed upgrade: no failure report, no recovery
                if (avifUpgrade) { throw new AvifUpgradeFallback('encode failed', true) }
                ctx.log.error({ err, urlString, imageKey }, 'sharp.toBuffer() failed')
                captureImageFailure('sharp_tobuffer_failed', ctx, { urlString, imageKey, origIsUpload, origFromCache, error: String(err) })
                if (options.blur) {
                    // A blur placeholder is decorative and sits behind the real image,
                    // so it is never worth more bytes than that image: no placeholder
                    // at all (a transparent pixel) beats the original. Never stored,
                    // and no-cache keeps it out of Varnish (which holds ?blur= URLs
                    // for 24h otherwise) and the CDN.
                    ctx.tag({blur: 'encode-failed'})
                    ctx.remove('ETag')
                    ctx.remove('Last-Modified')
                    ctx.set('Cache-Control', 'no-cache, no-store')
                    ctx.type = 'image/gif'
                    ctx.body = TRANSPARENT_PIXEL_GIF
                    return
                }
                // Every branch below serves the unprocessed original instead of a
                // rendered variant: Sharp cannot decode or process the source (an
                // unsupported HEIF bitstream, a truncated JPEG) but browsers are
                // lenient. As a passthrough it is never stored under imageKey, which
                // would make later requests skip resizing and format negotiation, and
                // it carries its own ETag, so a client that cached it is not told
                // "not modified" by the real variant once a later render succeeds.
                const reason = 'sharp could not process the source, original bytes served'
                if (origIsUpload) {
                    ctx.log.warn({ origKey }, 'serving original upload bytes after toBuffer failure')
                } else if (origFromCache) {
                    ctx.log.warn({ origKey }, 'serving original bytes after toBuffer failure on cached image')
                    try { await storeRemove(proxyStore, imageKey) } catch (_e) { /* best effort */ }
                } else {
                    ctx.log.warn({ origKey }, 'serving original bytes after toBuffer failure on fetched image')
                }
                rendered = isFallbackImage(origin) ? origin : passthroughImage(origin.bytes, reason)
                contentType = await mimeMagic(origin.bytes)
            }
        }
        } // end still Sharp pipeline

        if (avifUpgrade && !isRealImage(rendered)) { throw new AvifUpgradeFallback(`render ${rendered.kind}`, true) }
        if (avifUpgrade && !origFromCache) {
            // The source may answer with another picture by now. The stored WebP is
            // what this size looks like; an AVIF that shows anything else is dropped.
            const webp = await readStoredWebp()
            if (!webp) { throw new AvifUpgradeFallback('stored WebP unreadable') }
            const same = contentType === 'image/avif' && await samePicture(webp, rendered.bytes).catch(() => false)
            if (!same) { throw new AvifUpgradeFallback('fetched original shows another picture', true) }
        }
        // Legacy requests are never persisted (open proxy, see legacy-proxy.ts).
        // Everything else is decided by the value: storeImage writes a real render
        // and refuses a placeholder or a passthrough, whichever branch produced it.
        if (!isLegacy) {
            try {
                if (await storeImage(proxyStore, imageKey, rendered, storeSignal())) {
                    ctx.log.debug('stored converted %s', imageKey)
                    const vg = (ctx.state as GuardState).variantGuard
                    if (vg) { vg.stored = true }
                }
            } catch (err) {
                ctx.log.error({ err, imageKey }, 'failed to store converted proxy image')
                // Continue serving - storage failure shouldn't block response
            }
        }

    }

    // Stored above as the real WebP variant; this request negotiated AVIF, so it
    // goes out as the short-lived stand-in (#94)
    if (avifStandIn && isRealImage(rendered)) { rendered = avifStandInImage(rendered.bytes) }

    // The headers are a function of the value, not of a flag beside it
    ctx.set('Content-Type', contentType)
    // Vary on Accept header for proper content negotiation caching
    ctx.set('Vary', 'Accept')
    if (isFallbackImage(rendered)) {
        ctx.log.error({ finalUrl: urlString, reason: rendered.reason }, 'Responding with default image')
    }
    ctx.set('Cache-Control', cacheControlFor(rendered, IMMUTABLE_CACHE_CONTROL))
    ctx.set('ETag', etagFor(rendered, imageKey, rendered.bytes, rendered.bytes.length))
    ctx.body = rendered.bytes
}
