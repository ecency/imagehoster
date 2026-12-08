/**
 * Stored AVIF variants written before AVIF_OPTIONS are 4:4:4, the AV1 High
 * profile, which many Android phones cannot decode. A hit on one is converted
 * from its own stored bytes (already sized, so neither the original nor a fetch
 * is needed) and written back over the key. When the conversion cannot run (the
 * encoder is busy, the client left, the bytes do not decode) the stored bytes
 * are served as they always were and kept for a later request to repair: never
 * a 503 or a placeholder where a stored image used to answer.
 */
import {AbstractBlobStore} from 'abstract-blob-store'
import {PassThrough} from 'stream'
import Sharp from 'sharp'

import {KoaContext} from './common'
import {AVIF_OPTIONS, budgetSignal, MAX_INPUT_PIXELS, STORE_OP_TIMEOUT_MS} from './constants'
import {clientGoneSignal, runEncode} from './encode-limit'
import {isHighProfileAvif, readStream, storeWrite} from './utils'

const HEAD_BYTES = 16384

export interface StoredVariant {
    head: Buffer
    stream: NodeJS.ReadableStream
}

/**
 * The variant to serve in place of [variant]: the same one when it is not a
 * High profile AVIF, else its Main profile conversion (stored over [key]), or
 * its own bytes when the conversion did not happen. Undefined only when the
 * stored bytes could not be read, which the caller treats as a miss.
 */
export async function mainProfileVariant(
    ctx: KoaContext,
    store: AbstractBlobStore,
    key: string,
    variant: StoredVariant,
    target: {width?: number, height?: number},
    storeSignal: () => AbortSignal | undefined,
    input?: NodeJS.ReadableStream,
): Promise<{variant: StoredVariant, size: number} | undefined> {
    if (!isHighProfileAvif(variant.head)) { return {variant, size: -1} }
    // the head reader hands back its own stream; the store's ([input]) is closed
    // here once read, as some store streams do not close themselves at the end
    const close = () => {
        for (const s of [variant.stream, input] as Array<NodeJS.ReadableStream & {destroy?: () => void} | undefined>) {
            if (s && s.destroy) { s.destroy() }
        }
    }
    // before the read: a client that leaves during it must still cancel the encode
    const clientGone = clientGoneSignal(ctx)
    let stored: Buffer
    try {
        stored = await readStream(variant.stream, storeSignal())
    } catch (err) {
        ctx.log.warn({err: (err as Error).message, imageKey: key}, 'High profile AVIF variant read failed, treating as a miss')
        close()
        return undefined
    }
    close()
    let bytes = stored
    try {
        const converted = await runEncode(
            () => Sharp(stored, {limitInputPixels: MAX_INPUT_PIXELS}).avif(AVIF_OPTIONS).toBuffer(),
            target, clientGone, {shedWhenBusy: true})
        if (!isHighProfileAvif(converted)) {
            bytes = converted
            ctx.tag({repaired_variant: 'avif_high_profile'})
            try {
                // a budget of its own: the request's may be spent by the queue and
                // the encode, and a write that never lands means every later hit
                // converts the same variant again
                await storeWrite(store, key, converted, budgetSignal(undefined, STORE_OP_TIMEOUT_MS))
            } catch (err) {
                ctx.log.warn({err: (err as Error).message, imageKey: key}, 'repaired AVIF variant not stored')
            }
        }
    } catch (err) {
        ctx.tag({repaired_variant: 'avif_high_profile_deferred'})
        ctx.log.info({err: (err as Error).message, imageKey: key}, 'High profile AVIF variant not converted now, served as stored')
    }
    const stream = new PassThrough()
    stream.end(bytes)
    return {variant: {head: bytes.subarray(0, HEAD_BYTES), stream}, size: bytes.length}
}
