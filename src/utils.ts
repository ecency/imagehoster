/** Misc utils. */

import { AbstractBlobStore, BlobKey } from 'abstract-blob-store'
import config from 'config'
import { createHash } from 'crypto'
import { fileTypeFromBuffer } from 'file-type'
import * as fs from 'fs'
import * as http from 'http'
import * as multihash from 'multihashes'
import * as needle from 'needle'
import * as path from 'path'
import Sharp from 'sharp'
import type {Metadata, Sharp as SharpImage} from 'sharp'
import { URL } from 'url'

// Before ./blacklist, which fetches the block lists while it is loaded and needs them
import { AVIF_OPTIONS, INTERNAL_SERVICE_ORIGINS, isEmptyImageUrl, MAX_ANIMATED_INPUT_PIXELS, MAX_FETCH_SIZE, MAX_INPUT_PIXELS } from './constants'
import { domainBlacklist, imageBlacklist } from './blacklist'
import { APIError } from './error'
import {fetchImageWithFallbacks} from './fetch-image'
import { logger } from './logger'

/**
 * Pin how many threads libvips uses per operation.
 *
 * Sharp sets this to 1 on glibc only when it detects neither jemalloc nor
 * MALLOC_ARENA_MAX (node_modules/sharp/dist/utility.cjs, since 0.35.3). The
 * Dockerfile sets MALLOC_ARENA_MAX, so from that release sharp alone leaves
 * libvips at one thread per core in every worker process at once. With 6
 * workers on 12 hardware threads that is 72 pixel threads competing for 12
 * cores, and nothing in the code would say why.
 *
 * Setting it explicitly makes the invariant the service actually relies on
 * visible and independent of that detection (test/sharp-concurrency.ts).
 *
 * Anything non-finite or below 1 is coerced to 1, deliberately: libvips treats 0
 * as "keep the current value", which under a future preload would mean the
 * init-derived core count rather than the intended clamp.
 */
const SHARP_CONCURRENCY = (() => {
    if (!config.has('sharp_concurrency')) { return 1 }
    const v = Number(config.get('sharp_concurrency'))
    return Number.isFinite(v) && v >= 1 ? Math.floor(v) : 1
})()
Sharp.concurrency(SHARP_CONCURRENCY)

export function getSharpConcurrency(): number {
    return Sharp.concurrency()
}

export const AcceptedContentTypes = [
    'image/gif',
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/svg+xml',
    'image/svg',
    'image/bmp',
    'image/apng',
    'image/avif',
    'image/heic',
    'image/heif',
]

export function parseBool(input: any): boolean {
    if (typeof input === 'string') {
        input = input.toLowerCase().trim()
    }
    switch (input) {
        case true:
        case 1:
        case '1':
        case 'y':
        case 'yes':
        case 'on':
            return true
        case 0:
        case false:
        case '0':
        case 'n':
        case 'no':
        case 'off':
            return false
        default:
            throw new Error(`Ambiguous boolean: ${input}`)
    }
}

export function camelToSnake(value: string) {
    return value.replace(/([A-Z])/g, (_, m) => `_${m.toLowerCase()}`).replace(/^_/, '')
}

/** The error a store call rejects with when its AbortSignal fires. */
export function storeAbortError(signal?: AbortSignal): Error {
    const err = new Error('store operation aborted: ' + ((signal && (signal.reason as any)?.message) || 'timeout'))
    err.name = 'AbortError'
    return err
}

export function isStoreAbort(err: any): boolean {
    return !!err && (err.name === 'AbortError' || err.name === 'TimeoutError')
}

/**
 * Collects a stream into a Buffer. With a signal, aborts the read and destroys the
 * stream when it fires, so a stalled object-store body cannot hold a request past
 * its budget whatever the store implementation does with the signal itself.
 */
export function readStream(stream: NodeJS.ReadableStream, signal?: AbortSignal) {
    return new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = []
        let settled = false
        const finish = (fn: () => void) => { if (!settled) { settled = true; if (signal) { signal.removeEventListener('abort', onAbort) } fn() } }
        const onAbort = () => finish(() => {
            if ((stream as any).destroy) { (stream as any).destroy() }
            reject(storeAbortError(signal))
        })
        if (signal) {
            if (signal.aborted) { onAbort(); return }
            signal.addEventListener('abort', onAbort, {once: true})
        }
        stream.on('data', (chunk) => chunks.push(chunk))
        stream.on('error', (err) => finish(() => {
            if ((stream as any).destroy) { (stream as any).destroy() }
            reject(err)
        }))
        stream.on('end', () => finish(() => resolve(Buffer.concat(chunks))))
    })
}

export async function mimeMagic(data: Buffer): Promise<string> {
    const result = await fileTypeFromBuffer(data)
    if (result) {
        return result.mime
    }
    // file-type can't detect text-based formats — check for SVG
    const head = data.slice(0, 512).toString('utf8').trim()
    if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) {
        return 'image/svg+xml'
    }
    return 'application/octet-stream'
}

/**
/**
 * Existence check that also reports the stored size when the store knows it
 * (every store here does: fs and memory from the object, S3 from HEAD). The
 * size is part of a real variant's validator, so the cache-hit path needs it
 * before it can answer a conditional request. With a signal, the budget is
 * handed to the store (the S3 store aborts the HEAD) and raced here as well, so
 * a store that ignores it still cannot hold the caller past the budget.
 */
export function storeStat(store: AbstractBlobStore, key: BlobKey, signal?: AbortSignal): Promise<{exists: boolean, size?: number}> {
    return new Promise((resolve, reject) => {
        let settled = false
        const finish = (fn: () => void) => { if (!settled) { settled = true; if (signal) { signal.removeEventListener('abort', onAbort) } fn() } }
        const onAbort = () => finish(() => reject(storeAbortError(signal)))
        if (signal) {
            if (signal.aborted) { onAbort(); return }
            signal.addEventListener('abort', onAbort, {once: true})
        }
        const opts: any = signal ? {key: typeof key === 'string' ? key : (key as any).key, signal} : key
        ;(store as any).exists(opts, (error: any, exists?: boolean, size?: number) => finish(() => {
            if (error) { reject(error) } else { resolve({exists: !!exists, size}) }
        }))
    })
}

/** Existence check with an optional budget; see storeStat. */
export function storeExists(store: AbstractBlobStore, key: BlobKey, signal?: AbortSignal): Promise<boolean> {
    return storeStat(store, key, signal).then((r) => r.exists)
}

/**
 * storeExistsBounded with the size: a stall or an error reads as absent.
 */
export async function storeStatBounded(
    store: AbstractBlobStore, key: string, signal: AbortSignal, log: any, what: string,
): Promise<{exists: boolean, size?: number}> {
    try {
        return await storeStat(store, key, signal)
    } catch (err) {
        log.warn({ err: (err as Error).message, key, what }, isStoreAbort(err)
            ? 'store lookup timed out, treating as absent'
            : 'store lookup failed, treating as absent')
        return {exists: false}
    }
}

/**
 * A store existence check that treats a stall as "absent". Every read handler
 * consults its stores before it fetches upstream, so a HEAD that hangs used to
 * consume the fetch budget before the first candidate was tried; with a budget
 * from `budgetSignal` the request loses one bounded wait and carries on to the
 * fetch path or the placeholder. A genuine error is logged and treated the same
 * way: the fetch path is the fallback for a store that cannot answer. Both are
 * `undefined`, for a caller that must tell them from a store that said no.
 */
export async function storeExistsBounded(
    store: AbstractBlobStore, key: string, signal: AbortSignal, log: any, what: string,
): Promise<boolean | undefined> {
    try {
        return await storeExists(store, key, signal)
    } catch (err) {
        log.warn({ err: (err as Error).message, key, what }, isStoreAbort(err)
            ? 'store lookup timed out, treating as absent'
            : 'store lookup failed, treating as absent')
        return undefined
    }
}

/**
 * Reads the first `bytes` of a stream (for sniffing) under a budget. On abort the
 * stream is destroyed and the caller gets an AbortError, so a stalled store cannot
 * hold a cache hit open past the request's budget.
 *
 * stream-head listens for errors only on its own internal stream, never on the
 * input, so an input that fails (an object-store GET that errors after the stream
 * was handed out) would emit an unhandled 'error' and take the process down. The
 * input's errors are owned here: before the head is read they reject this
 * promise; after it, they are forwarded to the output stream the caller holds,
 * where Koa's body handling or readStream() will see them.
 */
export async function streamHeadBounded(
    stream: NodeJS.ReadableStream, bytes: number, signal: AbortSignal,
): Promise<{head: Buffer, stream: NodeJS.ReadableStream}> {
    const streamHead = (await import('stream-head')).default
    return new Promise((resolve, reject) => {
        let settled = false
        let output: NodeJS.ReadableStream | undefined
        const destroyInput = (err?: Error) => { if ((stream as any).destroy) { (stream as any).destroy(err) } }
        const finish = (fn: () => void) => { if (!settled) { settled = true; signal.removeEventListener('abort', onAbort); fn() } }
        const onAbort = () => finish(() => {
            destroyInput()
            reject(storeAbortError(signal))
        })
        const onInputError = (err: Error) => {
            if (!settled) { finish(() => reject(err)); return }
            // the caller now owns the output; hand the failure to it rather than
            // letting an unlistened input emit
            if (output && (output as any).destroy) { (output as any).destroy(err) }
        }
        stream.on('error', onInputError)
        if (signal.aborted) { onAbort(); return }
        signal.addEventListener('abort', onAbort, {once: true})
        streamHead(stream as any, {bytes}).then(
            (r: any) => finish(() => { output = r.stream; resolve(r) }),
            (err: any) => finish(() => { destroyInput(); reject(err) }),
        )
    })
}

interface PutBufferStore {
    putBuffer(key: string, buf: Buffer, signal?: AbortSignal): Promise<void>
}

function hasPutBuffer(store: any): store is PutBufferStore {
    return typeof store.putBuffer === 'function'
}

/** Settles with `p`, or rejects with an AbortError once `signal` fires. A late rejection of `p` is swallowed. */
function raceSignal<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
    p.catch(() => undefined)
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(storeAbortError(signal))
        if (signal.aborted) { onAbort(); return }
        signal.addEventListener('abort', onAbort, {once: true})
        p.then(
            (v) => { signal.removeEventListener('abort', onAbort); resolve(v) },
            (e) => { signal.removeEventListener('abort', onAbort); reject(e) },
        )
    })
}

/**
 * Writes a blob. With a signal the S3 upload is aborted when it fires and the
 * caller gets an AbortError; a write on a request path is awaited before the
 * response goes out, so a stalled object store must not hold it either.
 */
export async function storeWrite(store: AbstractBlobStore, key: BlobKey, data: Buffer | string, signal?: AbortSignal) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
    // Use direct buffer upload for S3 stores (avoids stream double-buffering)
    if (hasPutBuffer(store)) {
        const k = typeof key === 'string' ? key : (key as any).key
        if (signal && signal.aborted) { throw storeAbortError(signal) }
        const put = store.putBuffer(k, buf, signal)
        // the signal is passed down, but a store may ignore it (the fs store) and
        // the S3 SDK does not cancel a retry backoff (a long Retry-After), so the
        // caller is released at the signal either way
        if (signal) { await raceSignal(put, signal) } else { await put }
        return { key: k }
    }
    return new Promise((resolve, reject) => {
        let settled = false
        const finish = (fn: () => void) => { if (!settled) { settled = true; if (signal) { signal.removeEventListener('abort', onAbort) } fn() } }
        const onAbort = () => finish(() => reject(storeAbortError(signal)))
        if (signal) {
            if (signal.aborted) { onAbort(); return }
            signal.addEventListener('abort', onAbort, {once: true})
        }
        const stream = store.createWriteStream(key, (error, metadata) => finish(() => {
            if (error) { reject(error) } else { resolve(metadata) }
        }))
        stream.write(buf)
        stream.end()
    })
}

export function base58Enc(value: string): string {
    return multihash.toB58String(Buffer.from(value, 'utf8'))
}

export function base58Dec(value: string): string {
    return multihash.fromB58String(value).toString('utf8')
}

export interface NeedleResponse extends http.IncomingMessage {
    body: any
    bytes: number
    cookies?: { [name: string]: any }
}

/** The answer to a fetch is larger than `maxBytes`, so the rest was not taken. */
export class BodyTooLargeError extends Error {
    constructor(maxBytes: number) {
        super(`Response body is larger than ${ maxBytes } bytes`)
        this.name = 'BodyTooLargeError'
    }
}

/** What an answer may be packed with. Any other name is passed on as it is. */
const CONTENT_ENCODINGS = new Set<unknown>(['gzip', 'x-gzip', 'deflate', 'x-deflate', 'br'])

/**
 * `maxBytes` is the limit for the body, as received and as unpacked. The promise
 * settles as soon as the answer ends, however it ends.
 */
export function fetchUrl(
    url: string,
    {signal, maxBytes = MAX_FETCH_SIZE, ...options}: needle.NeedleOptions & {maxBytes?: number, signal?: AbortSignal},
) {
    return new Promise<NeedleResponse>((resolve, reject) => {
        let settled = false
        let answer: any
        const body: any = needle.get(url, {...options, parse_cookies: false, decode_response: false}, (error, response) => {
            if (error) { return stop(error) }
            settle()
            resolve(response)
            // the answer may not have ended, and nothing reads it any more
            if (!response.complete) { body.request.destroy() }
        })
        const expired = () => stop(new Error('Fetch deadline reached'))
        const settle = () => {
            settled = true
            // or the signal keeps the answer until its time is up, as it would with needle's own listener
            signal?.removeEventListener('abort', expired)
        }
        const stop = (error: Error, connected = true) => {
            if (settled) { return }
            settle()
            // needle stays silent when the request had already ended by itself
            reject(error)
            // without the error: a complete answer has left the connection, where nobody would catch it
            body.request.destroy()
            // ends the unpacking too, which outlives the request
            if (connected) { body.destroy() }
            // needle's timers hold the answer until they end
            if (answer) { answer.body = [] }
        }
        const counter = () => {
            let bytes = 0
            return (chunk: Buffer) => {
                bytes += chunk.length
                if (bytes > maxBytes) { stop(new BodyTooLargeError(maxBytes)) }
            }
        }
        body.on('response', (response: http.IncomingMessage) => {
            answer = response
            if (!CONTENT_ENCODINGS.has(response.headers['content-encoding'])) { delete response.headers['content-encoding'] }
            // only `body` is used, so the bytes as received are not kept a second time
            Object.defineProperty(response, 'raw', {get: () => [], set: () => undefined})
            if (Number(response.headers['content-length']) > maxBytes) {
                // needle connects `body` after this event, so only the request can end here
                return stop(new BodyTooLargeError(maxBytes), false)
            }
            response.on('data', counter())
        })
        body.on('data', counter())
        body.on('close', () => stop(new Error('Answer ended early')))
        signal?.addEventListener('abort', expired, {once: true})
        if (signal?.aborted) { expired() }
    })
}

export enum ScalingMode {
    Cover,
    Fit,
}

export enum OutputFormat {
    Match,
    JPEG,
    PNG,
    WEBP,
    AVIF,
}

export interface ProxyOptions {
    width?: number
    height?: number
    mode: ScalingMode
    format: OutputFormat
    ignorecache?: number
    invalidate?: number
    blur?: boolean
}

export function getImageKey(origKey: string, options: ProxyOptions): string {
    if (options.mode === ScalingMode.Fit && options.format === OutputFormat.Match) {
        return `${origKey}_${options.width || 0}x${options.height || 0}${options.blur ? '_blur' : ''}`
    }
    const rv = [origKey, ScalingMode[options.mode], OutputFormat[options.format]]
    // Both dimensions are POSITIONAL, so a missing width has to hold its place.
    // Without the placeholder `?width=100` and `?height=100` built the same key,
    // and the first of the two to render was then served to the other under
    // `immutable, max-age=1y` with the variant's own ETag: a different image,
    // pinned for a year at the edge and in the store.
    //
    // The placeholder is only written when there is a height to disambiguate
    // from, so every key that already existed for a width, or for both, keeps
    // the bytes it has. Only height-only variants get a new key, and a new key
    // is a miss and a re-render, never a wrong answer.
    //
    // Deliberately NOT normalised to always-both (`..._600_0`). That reads more
    // consistently with the fit+match form above, which has always written both
    // axes and so never collided, but it would rename every width-only variant
    // in the store: a 15-minute sample of production keys is roughly 15-20%
    // `Fit_AVIF_600`, `Fit_AVIF_1280`, `Fit_AVIF_800` and friends, all of which
    // would re-render on next request to buy nothing a reader can see.
    if (options.width) { rv.push(options.width.toFixed(0)) } else if (options.height) { rv.push('0') }
    if (options.height) { rv.push(options.height.toFixed(0)) }
    if (options.blur) { rv.push('blur') }
    return rv.join('_')
}
export function getUrlHashKey(input: string): string {
    const hash = createHash('sha1').update(input).digest('hex')
    return 'U' + hash
}
export async function getSharpMetadataWithRetry(
    origData: Buffer,
    urlString: string,
    urlParams: string,
    userAgent: string,
    fallbackUrl: string,
    logger: any,
    // Without this the metadata-failure re-walk starts its own unbounded mirror
    // chain, on exactly the requests that are already slowest.
    deadlineAt?: number
): Promise<{ buffer: Buffer; metadata: Metadata; isFallback: boolean }> {
    const image = Sharp(origData, { failOn: 'none', limitInputPixels: MAX_INPUT_PIXELS })

    try {
        const metadata = await image.metadata()
        return { buffer: origData, metadata, isFallback: false }
    } catch (err) {
        logger.error({ err, urlString }, 'Sharp metadata() failed, attempting fallback image fetch')

        // Try alternate source once
        let fallback
        try {
            fallback = await fetchImageWithFallbacks(urlString, urlParams, userAgent, fallbackUrl, logger, {
                skipUrls: [urlString], // prevent infinite loop
                deadlineAt,
            })
        } catch (fetchErr) {
            logger.error({
                err: fetchErr,
                urlString,
                fallbackUrl
            }, 'metadata fallback fetch also failed')
            throw err // rethrow original metadata error
        }

        const fallbackImage = Sharp(fallback.res.body, { failOn: 'none', limitInputPixels: MAX_INPUT_PIXELS })
        try {
            const metadata = await fallbackImage.metadata()
            return { buffer: fallback.res.body, metadata, isFallback: fallback.isFallback }
        } catch (err2) {
            logger.error({
                err: err2,
                urlString,
                fallbackUrl
            }, 'metadata() failed even after fallback fetch')
            throw err2
        }
    }
}
export function parsePlainUrl(value: string): URL {
    try {
        return new URL(value)
    } catch (cause) {
        throw new APIError({ cause, code: APIError.Code.InvalidProxyUrl })
    }
}

export function safeParseInt(value: any): number | undefined {
    const basicNumber = parseInt(value, 10)
    return isNaN(basicNumber) ? undefined : basicNumber
}

/**
 * Decodes a /p/<key> path segment back into the source URL.
 *
 * A key that does not decode, or decodes to something that is not a URL, is a
 * client error and is rejected as one. It used to be substituted with the 1x1
 * placeholder upload instead, without being marked as a fallback, so the request
 * went on through the normal pipeline: the pixel was rendered, stored under the
 * placeholder's own key and served with the immutable 1y header, and a transient
 * failure on that path was cached at the edge under the image's ETag. A malformed
 * key can never become valid, so there is nothing to stand in for.
 * Raw URLs are deliberately not accepted here either.
 */
export function parseProxiedUrl(value: string): URL {
    let decoded: string
    try {
        decoded = base58Dec(value).replace(/\/+$/, '')
    } catch (cause) {
        throw new APIError({cause, code: APIError.Code.InvalidProxyUrl, info: {reason: 'key is not base58'}})
    }
    try {
        return new URL(decoded)
    } catch (cause) {
        throw new APIError({cause, code: APIError.Code.InvalidProxyUrl, info: {reason: 'key does not decode to a URL'}})
    }
}

export function getDefaultUrlAndParams(customUrl?: string): { url: URL, urlParams: string } {
    const urlStr = customUrl || config.get('default_avatar') as string
    const url = new URL(urlStr)
    const urlParams = base58Enc(url.toString())
    return { url, urlParams }
}

export function isInternalServiceUrl(url: URL): boolean {
    return INTERNAL_SERVICE_ORIGINS.includes(url.origin)
}

export function isInternalUploadUrl(url: URL): boolean {
    return isInternalServiceUrl(url) && url.pathname[1] === 'D'
}

export function isInternalProxyUrl(url: URL): boolean {
    return isInternalServiceUrl(url) && url.pathname.slice(0, 2) === '/p'
}

export function getProxyImageLimits() {
    return {
        maxWidth: safeParseInt(config.get('proxy_store.max_image_width')) || 1280,
        maxHeight: safeParseInt(config.get('proxy_store.max_image_height')) || 1280,
        maxCustomWidth: safeParseInt(config.get('proxy_store.max_custom_image_width')) || 8000,
        maxCustomHeight: safeParseInt(config.get('proxy_store.max_custom_image_height')) || 8000,
    }
}

/**
 * Cloudflare keys cache objects per hostname, so a purge naming only one of the
 * hostnames that front this service leaves the other one serving the old bytes
 * until it expires on its own. Every caller builds purge URLs from
 * `service_url`, so `https://images.ecency.com` was never purged at all.
 *
 * `INTERNAL_SERVICE_ORIGINS` is already the set of origins that are "us" (it
 * backs the double-proxy detection), so reuse it rather than tracking the list
 * twice and letting the two drift.
 *
 * A URL on some other host is passed through untouched: purge inputs are
 * built from our own origin today, but rewriting an external URL onto ours
 * would silently purge the wrong object if that ever changes.
 */
/**
 * The CDN cache-key tag. Cloudflare ignores `Vary: Accept`, so edge rewrites
 * append `_acc=<group>` to negotiated requests (see src/cache-key-tag.ts and
 * "Cloudflare" in CLAUDE.md). The rewrite is a plain concatenation, so the key
 * is the original query plus `&_acc=<group>`, `?&_acc=<group>` when it had none.
 */
export const CACHE_KEY_TAG = '_acc'
/**
 * The AVIF group's tag, which also names the AVIF encoding: bump it when the
 * AVIF this service writes changes, and every edge copy of the old encoding
 * drops out of use with no purge. `avif420`: 4:2:0 chroma, the AV1 Main profile
 * (see AVIF_OPTIONS); the edge copies under `avif` hold 4:4:4 (High profile)
 * that many Android phones cannot decode. Explicit `format=avif` /p/ requests
 * are tagged with it too, though they are not negotiated, so their key changes
 * with the encoding as well.
 */
export const AVIF_CACHE_KEY_TAG = 'avif420'
/** Earlier AVIF tags the origin still accepts while the edge rules move to the new one. */
export const PREVIOUS_AVIF_CACHE_KEY_TAGS = ['avif']
export const CACHE_KEY_TAG_VALUES = [AVIF_CACHE_KEY_TAG, 'webp', '0']
const EXPLICIT_PROXY_FORMATS = new Set(['jpeg', 'jpg', 'png', 'webp', 'avif'])

/** Whether the output format is negotiated: every /u/ image, and /p/ unless the query names one explicit format. */
export function isNegotiatedPath(pathname: string, format: unknown): boolean {
    if (pathname.startsWith('/u/')) { return true }
    if (!pathname.startsWith('/p/')) { return false }
    return !(typeof format === 'string' && EXPLICIT_PROXY_FORMATS.has(format))
}

/** `search` (with its `?`) minus every `_acc` pair, the rest exactly as written; '' when nothing is left. */
export function untaggedSearch(search: string): string {
    if (!search) { return '' }
    const kept = search.replace(/^\?/, '').split('&').filter((pair) => {
        const key = pair.split('=', 1)[0]
        let decoded = key
        try { decoded = decodeURIComponent(key) } catch { /* keep the raw key */ }
        return decoded !== CACHE_KEY_TAG
    })
    return kept.some((pair) => pair !== '') ? '?' + kept.filter((pair) => pair !== '').join('&') : ''
}

export function expandPurgeUrls(value: string | string[]): string[] {
    const input = Array.isArray(value) ? value : [value]
    const out = new Set<string>()
    for (const raw of input) {
        let parsed: URL
        try {
            parsed = new URL(raw)
        } catch (cause) {
            out.add(raw)
            continue
        }
        if (!INTERNAL_SERVICE_ORIGINS.includes(parsed.origin)) {
            out.add(raw)
            continue
        }
        const formats = parsed.searchParams.getAll('format')
        const negotiated = isNegotiatedPath(parsed.pathname, formats.length === 1 ? formats[0] : formats.length ? formats : undefined)
        // A URL taken from a request that came through the CDN already carries its
        // group's tag; rebuild every group from the query the client sent
        const search = negotiated ? untaggedSearch(parsed.search) : parsed.search
        for (const origin of INTERNAL_SERVICE_ORIGINS) {
            const url = new URL(`${parsed.pathname}${search}`, origin).toString()
            out.add(url)
            if (negotiated) {
                // What the CDN actually keys a negotiated request on
                for (const tag of CACHE_KEY_TAG_VALUES) {
                    out.add(`${url}${search ? '' : '?'}&${CACHE_KEY_TAG}=${tag}`)
                }
            } else if (parsed.pathname.startsWith('/p/') && formats.length === 1 && formats[0] === 'avif') {
                // an explicit AVIF is keyed on the encoding's tag (see AVIF_CACHE_KEY_TAG)
                out.add(`${url}&${CACHE_KEY_TAG}=${AVIF_CACHE_KEY_TAG}`)
            }
        }
    }
    return [...out]
}

/** Cloudflare rejects a purge naming more than 30 URLs, which would fail the whole batch. */
const PURGE_BATCH_SIZE = 30

let purgeUnconfiguredWarned = false

/**
 * True when the request carries the operator's invalidate token.
 *
 * The single gate for both `invalidate` and `ignorecache`, in all three handlers.
 * They force the same expensive work (skip the stored variant, re-fetch upstream,
 * re-decode, re-encode) so they belong behind the same credential, and behind one
 * implementation of it rather than three that can drift apart.
 *
 * An unset `invalidate_token` fails closed. The explicit check for that is belt
 * and braces: the equality below already rejects everything when `configured` is
 * empty, because an absent header fails `!!presented` and a present one can never
 * equal ''. Kept because relying on that is too subtle for an auth boundary.
 */
export function hasValidInvalidateKey(ctx: any): boolean {
    const configured = config.has('invalidate_token') ? config.get('invalidate_token') as string : ''
    if (!configured) {
        return false
    }
    const presented = ctx && typeof ctx.get === 'function' ? ctx.get('x-invalidate-key') : ''
    return !!presented && presented === configured
}

/**
 * A form of a user-supplied URL that is safe to write to a log.
 *
 * Source URLs come from post bodies, so their query strings are attacker-chosen
 * and sometimes carry credentials: sampling 2,000 live /p/ tokens found 2% with
 * a query string and two carrying real access tokens (a Firebase Storage
 * `token`, a googleusercontent `key`). Logging those verbatim writes working
 * credentials into the log stream and anything downstream of it, which is the
 * same class of mistake as the upload token that once reached Sentry.
 *
 * Origin and path are kept because that is what identifies the image during
 * triage. The query is replaced by a count so its presence is still visible.
 * Anything unparseable is truncated rather than passed through, since a string
 * that is not a URL is exactly the case where assumptions are least safe.
 */
export function redactUrlForLog(value: string | undefined | null): string {
    if (!value) {
        return ''
    }
    let parsed: URL
    try {
        parsed = new URL(value)
    } catch (cause) {
        return value.slice(0, 120)
    }
    const params = [...parsed.searchParams.keys()].length
    return `${parsed.origin}${parsed.pathname}` + (params > 0 ? `?<${params} param(s) redacted>` : '')
}

/** Mockable CDN credentials. Tests replace `get`. */
export const cdnSettings = {
    get: (): { token: string, zone: string } | undefined =>
        config.has('cloudflare_token') && config.has('cloudflare_zone')
            ? { token: config.get('cloudflare_token') as string, zone: config.get('cloudflare_zone') as string }
            : undefined,
}

/** Purge exact URLs at the CDN, on every service hostname. See sendPurge for the result. */
export function purgeCache(value: string | string[]): Promise<boolean> {
    return sendPurge('files', expandPurgeUrls(value), PURGE_BATCH_SIZE)
}

/**
 * Purge every cached URL under each path prefix, on every service hostname.
 * Unlike a URL purge this also clears the variants a URL purge cannot name:
 * any query string, and copies keyed on request headers such as Origin.
 * Prefixes are case-sensitive and must not contain a query.
 */
export function purgeCachePrefixes(paths: string[]): Promise<boolean> {
    const prefixes: string[] = []
    for (const path of paths) {
        for (const origin of INTERNAL_SERVICE_ORIGINS) {
            prefixes.push(`${new URL(origin).host}${path}`)
        }
    }
    return sendPurge('prefixes', prefixes, PREFIX_BATCH_SIZE)
}

/** Cloudflare accepts at most 100 prefixes per purge request. */
const PREFIX_BATCH_SIZE = 100

/**
 * Send a purge in batches. Resolves to whether Cloudflare confirmed every batch
 * with success: true; it never rejects, so callers that do not need the answer
 * can leave it unawaited. Unconfigured counts as success: no CDN to clear.
 */
function sendPurge(kind: 'files' | 'prefixes', items: string[], batchSize: number): Promise<boolean> {
    const cdn = cdnSettings.get()
    if (!cdn) {
        // Warn once rather than per call: a missing config is otherwise
        // indistinguishable from a successful purge, in the logs and everywhere else.
        if (!purgeUnconfiguredWarned) {
            purgeUnconfiguredWarned = true
            logger.warn('cloudflare_token/cloudflare_zone not configured, CDN purges are being skipped')
        }
        return Promise.resolve(true)
    }
    if (items.length === 0) {
        return Promise.resolve(true)
    }
    const batches: Array<Promise<boolean>> = []
    for (let i = 0; i < items.length; i += batchSize) {
        const batch = items.slice(i, i + batchSize)
        batches.push(fetch(`https://api.cloudflare.com/client/v4/zones/${cdn.zone}/purge_cache`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${cdn.token}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ [kind]: batch }),
            signal: AbortSignal.timeout(10_000),
        }).then(async (res) => {
            const body = await res.json().catch(() => null) as any
            // Success means Cloudflare said so: an unreadable body is unconfirmed.
            if (!res.ok || !body || body.success !== true) {
                logger.error({ status: res.status, body, [kind]: batch }, 'Cloudflare cache purge failed')
                return false
            }
            logger.info({ [kind]: batch }, 'Cloudflare cache purged')
            return true
        }).catch((err) => {
            logger.error({ err, [kind]: batch }, 'Cloudflare cache purge network error')
            return false
        }))
    }
    return Promise.all(batches).then((results) => results.every(Boolean))
}

export function stripWebpOrPng(value: string): string {
    return value.replace(/\.(webp|png)$/, '')
}

/**
 * Detect WebP support from Accept header for content negotiation
 */
export function supportsWebP(acceptHeader: string): boolean {
    return namesImageType(acceptHeader, 'image/webp')
}

/**
 * Whether these leading bytes of an AVIF (the head read off a stored variant) say
 * its AV1 stream is a profile other than Main: sharp's default 4:4:4 chroma
 * writes the High profile, which many Android phones cannot decode (see
 * AVIF_OPTIONS). Reads `seq_profile` from the `av1C` property: the box type,
 * then a marker/version byte, then three bits of profile. The box sits in the
 * `meta` box at the start of the file, well inside the 16 KB head. True when
 * any `av1C` in that box is not Main. Anything that is not an AVIF, or whose `av1C`
 * is not in the head, reads as false.
 */
export function isHighProfileAvif(head: Buffer): boolean {
    if (head.length < 12 || head.toString('latin1', 4, 8) !== 'ftyp') { return false }
    const brands = head.toString('latin1', 8, Math.min(head.length, 8 + head.readUInt32BE(0) - 8))
    if (!brands.includes('avif')) { return false }
    // every av1C inside the top-level `meta` box: an image with transparency has
    // one for its alpha plane too, and libheif may write either first. Only there,
    // never in image data or other boxes, where bytes can spell av1C by chance
    let meta: [number, number] | undefined
    for (let box = 0; box + 8 <= head.length;) {
        let size = head.readUInt32BE(box)
        if (size === 1 && box + 16 <= head.length) { size = Number(head.readBigUInt64BE(box + 8)) }
        if (head.toString('latin1', box + 4, box + 8) === 'meta') {
            meta = [box + 8, size === 0 ? head.length : Math.min(head.length, box + size)]
            break
        }
        if (size < 8) { break } // 0 (to the end of the file) or malformed
        box += size
    }
    if (!meta) { return false }
    for (let at = head.indexOf('av1C', meta[0]); at >= 0 && at + 6 <= meta[1]; at = head.indexOf('av1C', at + 4)) {
        if ((head[at + 5] >> 5) !== 0) { return true }
    }
    return false
}

/**
 * Detect AVIF support from Accept header for content negotiation
 */
export function supportsAvif(acceptHeader: string): boolean {
    return namesImageType(acceptHeader, 'image/avif')
}

/**
 * Accept entries with their q-values, most specific match first.
 *
 * Substring matching is not enough here: `image/png;q=0` contains `image/png`
 * while meaning the exact opposite, and `image/jpeg,image/*;q=0` contains a
 * wildcard while still enumerating.
 */
function parseAccept(acceptHeader: string): Array<{type: string, q: number}> {
    return acceptHeader
        .toLowerCase()
        .split(',')
        .map((part) => {
            const [type, ...params] = part.split(';').map((piece) => piece.trim())
            const qParam = params.find((param) => param.startsWith('q='))
            const q = qParam ? Number.parseFloat(qParam.slice(2)) : 1
            return {type, q: Number.isFinite(q) ? q : 1}
        })
        .filter((entry) => entry.type.length > 0)
}

/**
 * Whether the client named this exact type and did not reject it.
 *
 * Format negotiation asks this rather than `acceptsImageType`: a trailing
 * `*\/*;q=0.8` must not be read as AVIF or WebP support, or every browser would
 * be handed a format it never advertised.
 */
export function namesImageType(acceptHeader: string, type: string): boolean {
    const wanted = type.toLowerCase()
    return parseAccept(acceptHeader).some((entry) => entry.type === wanted && entry.q > 0)
}

/**
 * Whether the client left the door open for any image type.
 *
 * A client that enumerates image types (`image/webp,image/apng,*\/*;q=0.8` —
 * every browser image request looks like this) has told us what it decodes, so
 * a type missing from that list is a type it cannot read. A client that names
 * no image type at all (empty Accept, `*\/*` from curl and most bots, or an
 * `image/*` wildcard) told us nothing, so assume it copes rather than burning
 * CPU transcoding for it.
 */
export function acceptsAnyImageType(acceptHeader: string): boolean {
    // A named subtype enumerates even beside a wildcard, and a q=0 entry names
    // nothing — it rejects
    return !parseAccept(acceptHeader).some(
        (entry) => entry.q > 0 && entry.type.startsWith('image/') && entry.type !== 'image/*'
    )
}

/**
 * Whether the client will take this type, by the usual most-specific-match
 * rule: an exact entry decides on its own (including `;q=0`), otherwise the
 * type wildcard decides, otherwise `*\/*`. An empty Accept accepts anything.
 */
export function acceptsImageType(acceptHeader: string, type: string): boolean {
    const entries = parseAccept(acceptHeader)
    if (entries.length === 0) {
        return true
    }

    const wanted = type.toLowerCase()
    const wildcard = `${wanted.split('/')[0]}/*`
    const match = entries.find((entry) => entry.type === wanted) ||
        entries.find((entry) => entry.type === wildcard) ||
        entries.find((entry) => entry.type === '*/*')

    return match !== undefined && match.q > 0
}

/**
 * Whether a `OutputFormat.Match` response of this type would be undecodable.
 *
 * Match passes the original bytes through, which breaks for sources the
 * requesting client has no decoder for: HEIC/HEIF is renderable in almost no
 * browser, and an AVIF original reaching Match means negotiation already
 * established that this client did not advertise AVIF.
 */
export function needsMatchFallback(contentType: string, acceptHeader: string): boolean {
    const type = contentType.toLowerCase()
    if (type === 'image/heic' || type === 'image/heif') {
        return true
    }
    // AVIF is only undecodable for a client that enumerated its formats without it
    return type === 'image/avif' && !acceptsAnyImageType(acceptHeader)
}

/**
 * Pick an output format for a source the client cannot render. Returns the
 * content type to serve, and stages the conversion on the pipeline when one is
 * needed.
 *
 * PNG keeps transparency, but only for a client that will take PNG — replacing
 * one undecodable type with another would defeat the point. When alpha has to
 * go it is flattened onto white, since JPEG would otherwise composite it black.
 */
export function applyMatchFallbackFormat(
    image: SharpImage,
    contentType: string,
    acceptHeader: string,
    hasAlpha?: boolean
): string {
    if (!needsMatchFallback(contentType, acceptHeader)) {
        // A kept AVIF is still re-encoded, and sharp would write it 4:4:4 (the AV1
        // High profile) by default
        if (contentType.toLowerCase() === 'image/avif') { image.avif(AVIF_OPTIONS) }
        return contentType
    }

    // A trailing `*/*;q=0.8` counts, which is how browsers that name only a few
    // image types still leave PNG on the table
    if (hasAlpha && acceptsImageType(acceptHeader, 'image/png')) {
        image.png({force: true, compressionLevel: 9})
        return 'image/png'
    }

    if (hasAlpha) {
        image.flatten({background: '#ffffff'})
    }
    image.jpeg({quality: 80, force: true})
    return 'image/jpeg'
}

export function sanitizeIgnoreInvalidateParams(url: URL): URL {
    return new URL(
        url.toString()
            .replace(/[&?]ignorecache=1/, '')
            .replace(/[&?]invalidate=1/, '')
            .replace(/ignorecache|invalidate/, '')
    )
}

const BASE58_PROXY_TOKEN_RE = /\/p\/([1-9A-HJ-NP-Za-km-z]{20,})/

function collectEmbeddedUrls(value: string, out: string[]) {
    const lower = value.toLowerCase()
    for (let i = lower.indexOf('http', 1); i !== -1; i = lower.indexOf('http', i + 1)) {
        if (lower.startsWith('http://', i) || lower.startsWith('https://', i)) {
            out.push(value.slice(i))
        }
    }
}

/**
 * base58 decode is quadratic in token length; any real proxied source URL
 * yields a far shorter token, so a longer one is either garbage or padding
 * meant to make the URL uninspectable — flagged unresolved, never decoded.
 */
const BASE58_TOKEN_DECODE_CAP = 4096

/**
 * Source URLs hidden inside proxy-wrapper forms: path-embedded
 * (<proxy>/0x0/<source>, <proxy>/WxH/<source>), %-encoded (?url=<encoded>)
 * and base58 proxy tokens (<proxy>/p/<base58>).
 */
function extractWrappedUrls(url: string): { nested: string[], unresolved: boolean } {
    const nested: string[] = []
    let unresolved = false
    collectEmbeddedUrls(url, nested)
    try {
        const decoded = decodeURIComponent(url)
        if (decoded !== url) {
            collectEmbeddedUrls(decoded, nested)
        }
    } catch (_e) {
        // A malformed escape makes the URL only partially inspectable, but the
        // fragment never reaches upstream, so retry without it. If the rest
        // still fails to decode, a hidden encoded source cannot be ruled out:
        // flag unresolved so the caller fails closed
        const defragmented = url.split('#', 1)[0]
        try {
            const decoded = decodeURIComponent(defragmented)
            if (decoded !== defragmented) {
                collectEmbeddedUrls(decoded, nested)
            }
        } catch (_e2) {
            unresolved = true
        }
    }
    const token = url.match(BASE58_PROXY_TOKEN_RE)
    if (token) {
        if (token[1].length > BASE58_TOKEN_DECODE_CAP) {
            unresolved = true
        } else {
            try {
                const decoded = base58Dec(token[1])
                if (/^https?:\/\//i.test(decoded)) {
                    nested.push(decoded)
                }
            } catch (_e) { /* not a base58 payload */ }
        }
    }
    return { nested, unresolved }
}

/**
 * Total unique URL forms inspected per request. Overlapping suffix extraction
 * dedupes via the seen-set, so legitimate URLs resolve in a handful of items;
 * the budget only trips on adversarial inputs, which are then rejected.
 */
const WRAPPER_SCAN_BUDGET = 25

export function isBlacklistedUrl(url: string): boolean {
    const seen = new Set<string>([url])
    const queue: string[] = [url]
    let processed = 0
    while (queue.length > 0) {
        if (processed >= WRAPPER_SCAN_BUDGET) {
            // Budget exhausted with wrapper forms still unresolved: fail closed.
            // A URL too deeply or too broadly wrapped to inspect must be
            // rejected, not treated as allowed
            return true
        }
        const current = queue.pop()
        if (current === undefined) {
            break
        }
        processed++
        // Only exact matches of the empty 0x0 URL count, not URLs that start with it
        if (imageBlacklist.includes(current) || domainBlacklist.includes(current) || isEmptyImageUrl(current)) {
            return true
        }
        // A blocked source can hide behind ANY proxy-wrapper host (public
        // mirrors included, which the handler never unwraps) — queue every
        // embedded source form for inspection too
        const extracted = extractWrappedUrls(current)
        if (extracted.unresolved) {
            // a wrapper deliberately padded beyond inspectability: fail closed
            return true
        }
        for (const nested of extracted.nested) {
            if (!seen.has(nested)) {
                seen.add(nested)
                queue.push(nested)
            }
        }
    }
    return false
}

export function getOrigKeyFromUrl(url: URL, isUpload: boolean): string {
    if (isUpload) {
        return url.pathname.slice(1).split('/')[0]
    }
    const urlHash = createHash('sha1').update(url.toString()).digest()
    return 'U' + multihash.toB58String(multihash.encode(urlHash, 'sha1'))
}
/**
 * Whether a source should be treated as an animation, from Sharp metadata and
 * the sniffed content type.
 *
 * libvips reports `pages` for every multi-image container, not only for
 * animations: for HEIF it is the number of top-level images, and an iPhone photo
 * with an auxiliary image (gain map, depth) reports two. Only formats that can
 * actually animate get to say so through their page count. Anything else is a
 * still, whatever its page count, and is rendered from its primary image.
 * When the page count is unknown, GIF and APNG are assumed animated, the
 * conservative choice for the two formats where a flattened render loses frames.
 */
const ANIMATABLE_FORMATS = new Set(['gif', 'webp', 'png'])
export function isAnimatedSource(metadata: {format?: string, pages?: number}, contentType: string): boolean {
    const isGifOrApng = contentType === 'image/gif' || contentType === 'image/apng'
    if (metadata.pages == null) { return isGifOrApng }
    if (!ANIMATABLE_FORMATS.has(metadata.format || '')) { return false }
    return metadata.pages > 1
}

/**
 * The page to render for a still multi-image container, or undefined for Sharp's
 * default. Sharp always pins `page` (default 0) on formats that support pages,
 * which overrides libvips's own choice of the HEIF primary image, so a HEIC whose
 * primary is not the first top-level image would render an auxiliary image.
 */
export function primaryPageOf(metadata: {format?: string, pagePrimary?: number}): number | undefined {
    if (metadata.format !== 'heif') { return undefined }
    return typeof metadata.pagePrimary === 'number' && metadata.pagePrimary > 0 ? metadata.pagePrimary : undefined
}

/**
 * Stage the proxy's resize on a pipeline: the requested dimensions capped
 * against the configured limits, or the standard cap when the caller asked for
 * neither. Shared by the still and the animated render so an animation is sized
 * by exactly the same rules as the still it replaced.
 */
/**
 * The resize this request resolves to, without applying it.
 *
 * Split out of applyProxyResize so a caller can know the size it is about to
 * encode BEFORE paying for it. The animated path needs that: its cost is the
 * output box multiplied by the frame count, and a budget that reads the source
 * alone cannot see it.
 */
export function resolveProxyResize(
    metadata: {width?: number, height?: number},
    options: ProxyOptions,
    animated: boolean = false,
): {width?: number, height?: number, fit: 'cover' | 'inside', withoutEnlargement: boolean} {
    const { maxWidth, maxHeight, maxCustomWidth, maxCustomHeight } = getProxyImageLimits()
    let width: number | undefined = safeParseInt(options.width)
    let height: number | undefined = safeParseInt(options.height)

    // Cap user-specified dimensions against custom limits
    if (width !== undefined && width > 0) {
        if (width > maxCustomWidth) { width = maxCustomWidth }
    }
    if (height !== undefined && height > 0) {
        if (height > maxCustomHeight) { height = maxCustomHeight }
    }

    // When neither dimension is specified by the user, cap oversized images
    // to default max limits to save bandwidth. Only apply when BOTH are
    // unspecified — if one dimension is set, the other should auto-calculate
    // from aspect ratio to avoid unnatural crops.
    const bothUnspecified = (width === undefined || width === 0) && (height === undefined || height === 0)
    if (bothUnspecified) {
        if (metadata.width && metadata.width > maxWidth) { width = maxWidth }
        if (metadata.height && metadata.height > maxHeight) { height = maxHeight }
    }

    // Convert 0 to undefined for Sharp (means auto-calculate based on aspect ratio)
    if (width === 0) { width = undefined }
    if (height === 0) { height = undefined }

    switch (options.mode) {
        case ScalingMode.Cover:
            if (bothUnspecified) {
                // User didn't request specific dimensions — preserve aspect ratio
                return {width, height, fit: 'inside', withoutEnlargement: true}
            }
            // A requested box is honoured for a still, enlargement included: that
            // is what a cover crop means and callers depend on it. An ANIMATION
            // is never enlarged, because doing so multiplies the encode by the
            // square of the scale on EVERY frame while adding no detail, and the
            // scale is chosen by whoever wrote the URL.
            return {width, height, fit: 'cover', withoutEnlargement: animated}
        case ScalingMode.Fit:
        default:
            // Only set defaults if BOTH dimensions are undefined
            // If one dimension is defined, Sharp will auto-calculate the other
            if (width === undefined && height === undefined) {
                width = maxWidth
                height = maxHeight
            }
            return {width, height, fit: 'inside', withoutEnlargement: true}
    }
}

/**
 * The pixel box a resolved resize will actually produce, given the source.
 *
 * Exact for `inside` (the mode a feed thumbnail uses), where the scale is the
 * smallest of the requested ratios; `cover` is bounded rather than modelled,
 * which is enough for a budget and never under-counts. Undefined when the source
 * dimensions are unknown, so the caller can decide rather than assume.
 */
export function resolveOutputBox(
    metadata: {width?: number, height?: number},
    resize: {width?: number, height?: number, fit: 'cover' | 'inside', withoutEnlargement: boolean},
): {width: number, height: number} | undefined {
    const srcW = metadata.width
    const srcH = metadata.height
    if (!srcW || !srcH) { return undefined }

    if (resize.fit === 'cover') {
        const w = resize.width ?? srcW
        const h = resize.height ?? srcH
        return {
            width: Math.max(1, resize.withoutEnlargement ? Math.min(w, srcW) : w),
            height: Math.max(1, resize.withoutEnlargement ? Math.min(h, srcH) : h),
        }
    }

    const ratios: number[] = []
    if (resize.width) { ratios.push(resize.width / srcW) }
    if (resize.height) { ratios.push(resize.height / srcH) }
    if (resize.withoutEnlargement) { ratios.push(1) }
    const scale = ratios.length > 0 ? Math.min(...ratios) : 1
    return {width: Math.max(1, Math.round(srcW * scale)), height: Math.max(1, Math.round(srcH * scale))}
}

export function applyProxyResize(
    image: SharpImage,
    metadata: {width?: number, height?: number, orientation?: number, exif?: Buffer},
    options: ProxyOptions,
    animated: boolean = false,
): void {
    const {width, height, fit, withoutEnlargement} = resolveProxyResize(metadata, options, animated)
    applyOrientation(image, animated ? {} : metadata)
    image.resize(width, height, {fit, withoutEnlargement})
}

/**
 * The EXIF Orientation tag (1-8) from IFD0 of a raw EXIF block, as sharp hands
 * it back in `metadata.exif` (with or without the "Exif\0\0" prefix).
 * Undefined when the block is missing, malformed or holds no valid value.
 */
export function readExifOrientation(exif?: Buffer): number | undefined {
    if (!exif) { return undefined }
    const tiff = exif.subarray(0, 6).toString('latin1') === 'Exif\0\0' ? exif.subarray(6) : exif
    if (tiff.length < 8) { return undefined }
    const order = tiff.subarray(0, 2).toString('latin1')
    if (order !== 'II' && order !== 'MM') { return undefined }
    const le = order === 'II'
    const u16 = (o: number) => le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o)
    const u32 = (o: number) => le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o)
    if (u16(2) !== 42) { return undefined }
    const ifd = u32(4)
    if (ifd + 2 > tiff.length) { return undefined }
    const count = u16(ifd)
    for (let i = 0; i < count; i++) {
        const entry = ifd + 2 + i * 12
        if (entry + 12 > tiff.length) { return undefined }
        if (u16(entry) !== 0x0112) { continue }
        // Exactly one SHORT, which sits left-justified in the 4-byte value field
        const value = u16(entry + 2) === 3 && u32(entry + 4) === 1 ? u16(entry + 8) : undefined
        return value !== undefined && value >= 1 && value <= 8 ? value : undefined
    }
    return undefined
}

/**
 * Upright an image from its EXIF orientation. libvips reads the tag itself, but
 * libexif drops the whole of IFD0 when it also holds an out-of-range thumbnail
 * pointer, which some phone uploads write. libvips then reports no orientation
 * and `.rotate()` does nothing, while the re-encode strips the EXIF block, so the
 * photo is served on its side. In that case the tag is read here and applied
 * explicitly. sharp mirrors before it rotates, which the pairs below allow for.
 */
export function applyOrientation(
    image: SharpImage,
    metadata: {orientation?: number, exif?: Buffer},
): void {
    const fallback = metadata.orientation === undefined ? readExifOrientation(metadata.exif) : undefined
    switch (fallback) {
        case 2: image.flop(); break
        case 3: image.rotate(180); break
        case 4: image.flip(); break
        case 5: image.rotate(90).flip(); break
        case 6: image.rotate(90); break
        case 7: image.rotate(270).flip(); break
        case 8: image.rotate(270); break
        default: image.rotate()
    }
}

export function buildSharpPipeline(buffer: Buffer, animated: boolean = false, page?: number) {
    return Sharp(buffer, {
        failOn: 'none', animated,
        // An animated read loads every frame, so it is measured against the
        // budget written for that: the still one describes a single frame's
        // memory and rejects perfectly ordinary animations when summed.
        limitInputPixels: animated ? MAX_ANIMATED_INPUT_PIXELS : MAX_INPUT_PIXELS,
        ...(page !== undefined ? { page } : {}),
    })
}

function isPrivateIPv4(host: string): boolean {
    return (
        host === 'localhost' ||
        host === '0.0.0.0' ||
        host.startsWith('127.') ||
        host.startsWith('10.') ||
        host.startsWith('192.168.') ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
        host.startsWith('169.254.') ||
        host.endsWith('.local')
    )
}

function mappedIPv6ToDotted(hexTail: string): string | undefined {
    // hexTail is e.g. "7f00:1" (Node normalizes/compresses hex)
    const parts = hexTail.split(':')
    if (parts.length !== 2) { return undefined }
    const hi = parts[0].padStart(4, '0')
    const lo = parts[1].padStart(4, '0')
    if (hi.length !== 4 || lo.length !== 4) { return undefined }
    return [
        parseInt(hi.slice(0, 2), 16),
        parseInt(hi.slice(2, 4), 16),
        parseInt(lo.slice(0, 2), 16),
        parseInt(lo.slice(2, 4), 16),
    ].join('.')
}

export function assertPublicUrl(url: URL): void {
    const err = { code: APIError.Code.InvalidProxyUrl, message: 'Private URLs not allowed' }
    // Only allow http and https
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new APIError(err)
    }
    // Strip brackets (IPv6) and trailing dot (FQDN)
    const lower = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')

    if (isPrivateIPv4(lower)) {
        throw new APIError(err)
    }

    // IPv6 loopback and unspecified
    if (lower === '::1' || lower === '::') {
        throw new APIError(err)
    }
    // IPv6 link-local fe80::/10 (fe80:: through febf::)
    if (/^fe[89ab][0-9a-f]:/.test(lower)) {
        throw new APIError(err)
    }
    // IPv6 ULA fc00::/7 (fc00:: through fdff::) — only match IPv6 literals (contain :)
    if (/^f[cd][0-9a-f]{2}:/.test(lower)) {
        throw new APIError(err)
    }

    // IPv4-mapped IPv6 (::ffff:a.b.c.d or ::ffff:XXYY:ZZWW)
    const mapped = lower.match(/^::ffff:(.+)$/)
    if (mapped) {
        const tail = mapped[1]
        if (tail.includes('.')) {
            // Dotted form: ::ffff:127.0.0.1
            if (isPrivateIPv4(tail)) { throw new APIError(err) }
        } else {
            // Hex form: ::ffff:7f00:1 (Node normalizes to this)
            const dotted = mappedIPv6ToDotted(tail)
            if (dotted && isPrivateIPv4(dotted)) { throw new APIError(err) }
        }
    }
}

export function storeRemove(store: AbstractBlobStore, key: string): Promise<void> {
    return new Promise((resolve, reject) => {
        store.remove({ key }, (err) => {
            if (err) {
                return reject(err)
            }
            resolve()
        })
    })
}

/** Stream directory entries and delete matches in-place — O(1) memory. */
async function removeFsKeysByPrefix(store: AbstractBlobStore, root: string, prefix: string): Promise<number> {
    let dir
    try {
        dir = await fs.promises.opendir(root)
    } catch (err: any) {
        if (err && err.code === 'ENOENT') { return 0 }
        throw err
    }
    let count = 0
    for await (const entry of dir) {
        if (entry.name.startsWith(prefix)) {
            try {
                await storeRemove(store, entry.name)
                count++
            } catch (err) {
                logger.error({ err, key: entry.name }, 'failed to remove key during prefix deletion')
            }
        }
    }
    return count
}

export async function storeRemoveByPrefix(store: AbstractBlobStore, prefix: string): Promise<number> {
    const customRemoveByPrefix = (store as any).removeByPrefix
    if (typeof customRemoveByPrefix === 'function') {
        return await customRemoveByPrefix.call(store, prefix)
    }

    const memoryData = (store as any).data
    if (memoryData && typeof memoryData === 'object') {
        const keys = Object.keys(memoryData).filter((key) => key.startsWith(prefix))
        for (const key of keys) {
            delete memoryData[key]
        }
        return keys.length
    }

    const root = (store as any).path
    if (typeof root === 'string') {
        return await removeFsKeysByPrefix(store, root, prefix)
    }

    logger.warn({ prefix }, 'store does not support prefix invalidation')
    return 0
}
