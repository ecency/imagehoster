/**
 * Stored AVIF variants written before AVIF_OPTIONS are 4:4:4, the AV1 High
 * profile, which many Android phones cannot decode. A hit on one is converted
 * from its own stored bytes (already sized, so neither the original nor a fetch
 * is needed) and written back over the key.
 *
 * The repair is opportunistic and never makes a hit wait or fail:
 * - it never queues for an encode slot: with no slot free right now it is put
 *   off (a queue wait could outlast the edge's first-byte timeout, and a hit
 *   must not compete with renders the queue exists for). Small targets are
 *   gated too, unlike a fresh render: a burst of cold avatar hits is exactly
 *   the load right after deploy;
 * - at most one repair per key and REPAIR_CONCURRENCY per worker are in flight,
 *   and only a variant of at most REPAIR_MAX_BYTES is read, so a burst of hits
 *   holds a bounded amount of memory;
 * - a key whose conversion failed is not tried again for FAILED_TTL_MS.
 * A put-off repair serves the stored bytes, `deferred`: the caller answers them
 * uncacheable and without a 304, so no cache in front of the service keeps the
 * High profile copy (an edge refill after a purge would otherwise pin it for a
 * year), and a later request repairs it.
 *
 * The write-back replaces the key only while it still holds the bytes that were
 * converted (`replaceIfUnchanged`), so a repair never brings back a variant that
 * was invalidated, or overwrites the fresh render stored after it.
 */
import {AbstractBlobStore} from 'abstract-blob-store'
import {PassThrough} from 'stream'
import Sharp from 'sharp'

import {KoaContext} from './common'
import {AVIF_OPTIONS, budgetSignal, MAX_INPUT_PIXELS, STORE_OP_TIMEOUT_MS} from './constants'
import {clientGoneError, clientGoneSignal, encodeLimitStats, isEncodeAborted, isEncodeShed, withEncodeSlot} from './encode-limit'
import {isHighProfileAvif, storeAbortError, storeWrite} from './utils'

const HEAD_BYTES = 16384

/** Largest stored variant a repair reads into memory; a larger one is served as stored. */
export const REPAIR_MAX_BYTES = 4 * 1024 * 1024
/** How long a key whose conversion failed is served as stored without another attempt. */
export const FAILED_TTL_MS = 60 * 60 * 1000
const FAILED_MAX_KEYS = 10000

/** Cache-Control of a put-off repair: `no-cache` is what keeps it out of Varnish. */
export const DEFERRED_CACHE_CONTROL = 'no-cache, no-store'

export interface StoredVariant {
    head: Buffer
    stream: NodeJS.ReadableStream
}

export interface RepairResult {
    variant: StoredVariant
    /** bytes of the variant served, or -1 when it is the stored one, unread */
    size: number
    /** answer it uncacheable and never 304: a High profile AVIF served as stored,
     *  or a conversion of bytes the key no longer holds */
    deferred: boolean
}

export interface RepairOptions {
    /** the stored size from the stat, checked before anything is read */
    storedSize?: number
    /** false: serve the conversion but never write it (legacy proxy requests) */
    persist?: boolean
}

const inFlight = new Set<string>()
const failedUntil = new Map<string, number>()

/** The repairs one worker may hold at once: one per encode slot. */
function repairConcurrency(): number {
    return encodeLimitStats().limit
}

function recentlyFailed(key: string): boolean {
    const until = failedUntil.get(key)
    if (until === undefined) { return false }
    if (until > Date.now()) { return true }
    failedUntil.delete(key)
    return false
}

function rememberFailure(key: string) {
    failedUntil.delete(key)
    failedUntil.set(key, Date.now() + FAILED_TTL_MS)
    // a Map iterates in insertion order: drop the oldest past the cap
    while (failedUntil.size > FAILED_MAX_KEYS) {
        failedUntil.delete(failedUntil.keys().next().value as string)
    }
}

/** Exposed for tests. */
export function resetRepairState() {
    inFlight.clear()
    failedUntil.clear()
}

function destroyAll(streams: Array<NodeJS.ReadableStream | undefined>) {
    for (const s of streams as Array<NodeJS.ReadableStream & {destroy?: () => void} | undefined>) {
        if (s && s.destroy) { s.destroy() }
    }
}

/**
 * Collects a stream and closes it, refusing past [maxBytes], and stopping at [storeSignal]
 * (an AbortError) or [clientGone] (the encode limiter's aborted error, which the
 * error middleware answers as a closed request).
 */
function readBounded(stream: NodeJS.ReadableStream, maxBytes: number,
                     storeSignal?: AbortSignal, clientGone?: AbortSignal): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = []
        let total = 0
        let settled = false
        const signals = [storeSignal, clientGone].filter(Boolean) as AbortSignal[]
        const finish = (fn: () => void) => {
            if (settled) { return }
            settled = true
            for (const s of signals) { s.removeEventListener('abort', onAbort) }
            fn()
        }
        const stop = (err: Error) => finish(() => { destroyAll([stream]); reject(err) })
        const onAbort = () => stop(clientGone && clientGone.aborted ? clientGoneError() : storeAbortError(storeSignal))
        for (const s of signals) {
            if (s.aborted) { onAbort(); return }
            s.addEventListener('abort', onAbort, {once: true})
        }
        stream.on('data', (chunk: Buffer) => {
            total += chunk.length
            if (total > maxBytes) {
                const err = new Error(`stored variant over ${ maxBytes } bytes`)
                err.name = 'RepairTooLarge'
                stop(err)
                return
            }
            chunks.push(chunk)
        })
        stream.on('error', (err) => stop(err))
        // closed at the end too: some store streams do not close themselves
        stream.on('end', () => finish(() => { destroyAll([stream]); resolve(Buffer.concat(chunks)) }))
    })
}

/**
 * Replaces [key] with [data] only while it holds [expected]. A store that can
 * do it itself (the fs store) is asked to; otherwise the key is read back and
 * compared just before the write, which leaves the read-to-write gap open (the
 * memory store in tests has none; the S3 store is not used as a proxy store).
 */
async function replaceIfUnchanged(store: AbstractBlobStore, key: string, expected: Buffer, data: Buffer, signal: AbortSignal): Promise<boolean> {
    const own = (store as any).replaceIfUnchanged
    if (typeof own === 'function') {
        // the fs store takes no signal: the caller is released at it either way
        const replace: Promise<boolean> = own.call(store, key, expected, data)
        replace.catch(() => undefined)
        return new Promise<boolean>((resolve, reject) => {
            const onAbort = () => reject(storeAbortError(signal))
            if (signal.aborted) { onAbort(); return }
            signal.addEventListener('abort', onAbort, {once: true})
            replace.then(
                (v) => { signal.removeEventListener('abort', onAbort); resolve(v) },
                (e) => { signal.removeEventListener('abort', onAbort); reject(e) },
            )
        })
    }
    let current: Buffer
    try {
        current = await readBounded(store.createReadStream({key, signal} as any), expected.length, signal)
    } catch (_err) {
        return false // gone, or no longer the same bytes
    }
    if (!current.equals(expected)) { return false }
    await storeWrite(store, key, data, signal)
    return true
}

/**
 * The variant to serve in place of [variant]: the same one when it is not a
 * High profile AVIF, else its Main profile conversion (stored over [key]), or
 * the stored bytes marked `deferred` when the conversion did not happen now.
 * Undefined only when the stored bytes could not be read, which the caller
 * treats as a miss. Throws the encode limiter's aborted error when the client
 * left during the read.
 */
export async function mainProfileVariant(
    ctx: KoaContext,
    store: AbstractBlobStore,
    key: string,
    variant: StoredVariant,
    storeSignal: () => AbortSignal | undefined,
    input?: NodeJS.ReadableStream,
    opts: RepairOptions = {},
): Promise<RepairResult | undefined> {
    if (!isHighProfileAvif(variant.head)) { return {variant, size: -1, deferred: false} }
    const putOff = (reason: string): RepairResult => {
        ctx.tag({repaired_variant: `avif_high_profile_${ reason }`})
        return {variant, size: -1, deferred: true}
    }
    // Every check before the read is synchronous, so two hits on one key cannot
    // both pass the in-flight check
    if (recentlyFailed(key)) { return putOff('failed_before') }
    if (inFlight.has(key)) { return putOff('in_flight') }
    if (opts.storedSize !== undefined && opts.storedSize > REPAIR_MAX_BYTES) { return putOff('too_large') }
    const gate = encodeLimitStats()
    if (inFlight.size >= repairConcurrency() || gate.active >= gate.limit) { return putOff('busy') }
    inFlight.add(key)
    try {
        // the head reader hands back its own stream; the store's ([input]) is
        // closed here once read, as some store streams do not close themselves
        const clientGone = clientGoneSignal(ctx)
        let stored: Buffer
        try {
            stored = await readBounded(variant.stream, REPAIR_MAX_BYTES, storeSignal(), clientGone)
        } catch (err) {
            destroyAll([variant.stream, input])
            if (isEncodeAborted(err)) { throw err }
            ctx.log.warn({err: (err as Error).message, imageKey: key}, 'High profile AVIF variant read failed, treating as a miss')
            return undefined
        }
        destroyAll([variant.stream, input])
        const asStored = (reason: string): RepairResult => {
            ctx.tag({repaired_variant: `avif_high_profile_${ reason }`})
            const stream = new PassThrough()
            stream.end(stored)
            return {variant: {head: stored.subarray(0, HEAD_BYTES), stream}, size: stored.length, deferred: true}
        }
        let converted: Buffer
        try {
            // shedAt 0: run now on a free slot or not at all, whatever the size
            converted = await withEncodeSlot(
                () => Sharp(stored, {limitInputPixels: MAX_INPUT_PIXELS}).avif(AVIF_OPTIONS).toBuffer(),
                clientGone, {shedAt: 0})
        } catch (err) {
            if (isEncodeAborted(err)) { throw err }
            if (isEncodeShed(err)) { return asStored('busy') }
            rememberFailure(key)
            ctx.log.info({err: (err as Error).message, imageKey: key}, 'High profile AVIF variant not converted, served as stored')
            return asStored('failed')
        }
        if (isHighProfileAvif(converted)) {
            rememberFailure(key)
            return asStored('failed')
        }
        ctx.tag({repaired_variant: 'avif_high_profile'})
        // unless the key is confirmed to hold this conversion now (it changed under
        // the repair, or the write failed or timed out while an invalidation may
        // have landed), this client still gets a Main profile image, but no cache
        // may keep it. A legacy request never writes, and is cached as before.
        let superseded = opts.persist !== false
        if (opts.persist !== false) {
            try {
                // a budget of its own: the request's may be spent by the encode, and
                // a write that never lands means every later hit converts it again
                const replaced = await replaceIfUnchanged(store, key, stored, converted, budgetSignal(undefined, STORE_OP_TIMEOUT_MS))
                superseded = !replaced
                if (!replaced) {
                    ctx.tag({repaired_variant: 'avif_high_profile_superseded'})
                    ctx.log.info({imageKey: key}, 'stored variant changed during the AVIF repair, not replaced')
                }
            } catch (err) {
                ctx.log.warn({err: (err as Error).message, imageKey: key}, 'repaired AVIF variant not stored')
            }
        }
        const stream = new PassThrough()
        stream.end(converted)
        return {variant: {head: converted.subarray(0, HEAD_BYTES), stream}, size: converted.length, deferred: superseded}
    } finally {
        inFlight.delete(key)
    }
}
