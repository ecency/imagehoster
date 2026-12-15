import 'mocha'
import assert from 'assert'
import {createHash} from 'crypto'
import * as fs from 'fs'
import * as http from 'http'
import * as multihash from 'multihashes'
import needle from 'needle'
import * as path from 'path'
import {PassThrough} from 'stream'
import sharp from 'sharp'

import {app} from './../src/app'
import {EventEmitter} from 'events'

import {DEFERRED_CACHE_CONTROL, mainProfileVariant, REPAIR_MAX_BYTES, resetRepairState} from './../src/avif-repair'
import {proxyStore} from './../src/common'
import {encodeLimitStats, isEncodeAborted, withEncodeSlot} from './../src/encode-limit'
import {
    base58Enc, getImageKey, getUrlHashKey, isHighProfileAvif, OutputFormat, readStream, ScalingMode, storeRemove, storeWrite,
} from './../src/utils'
import {mockProfiles, pointHealthyProfileAt} from './index'

/**
 * The AV1 profile in an AVIF's `av1C` box: 0 (Main) is 4:2:0 or monochrome, 1 (High) is 4:4:4.
 * Read here independently of the service's own reader, so the tests do not trust the code they check.
 */
function av1Profile(bytes: Buffer): number | undefined {
    const at = bytes.indexOf('av1C')
    if (at < 0 || at + 6 > bytes.length) { return undefined }
    return bytes[at + 5] >> 5
}

const AVIF_ACCEPT = {accept: 'image/avif,image/webp,*/*'}

/** Takes every encode slot of this worker until the returned function is called. */
async function holdAllSlots(): Promise<() => Promise<void>> {
    const releases: Array<() => void> = []
    const held: Array<Promise<void>> = []
    for (let i = 0; i < encodeLimitStats().limit; i++) {
        held.push(withEncodeSlot(() => new Promise<void>((resolve) => releases.push(resolve)), undefined))
    }
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(encodeLimitStats().active, encodeLimitStats().limit, 'every slot is taken')
    return async () => { releases.forEach((release) => release()); await Promise.all(held) }
}

/** A request context for calling the repair directly, recording its tags. */
function repairCtx(res?: any): any {
    const tags: any[] = []
    return {tags, res, log: {warn() { /* quiet */ }, info() { /* quiet */ }}, tag(t: any) { tags.push(t) }}
}

/** A stored variant handed to the repair the way the handlers do: its head and a stream of all of it. */
function storedVariant(bytes: Buffer, stream: PassThrough = new PassThrough()) {
    return {head: bytes.subarray(0, 16384), stream}
}

/**
 * Pads an AVIF past the head read and the stream buffers with bytes after its
 * last box, which decoders ignore, so its size does not depend on the encoder.
 */
const padded = (avif: Buffer) => Buffer.concat([avif, Buffer.alloc(512 * 1024)])

/**
 * Android requires decoders for the AV1 Main profile only, and many phones decode nothing else, so an AVIF in
 * the High profile (sharp's default 4:4:4 chroma) never shows there while the device takes 4:2:0 AVIF fine.
 */
describe('avif chroma', function() {
    let port: number
    let imagePort: number
    const server = http.createServer(app.callback())
    // a Main profile AVIF source, the kind an AVIF-taking client's format=match render starts from
    let avifSource: Buffer
    before(async function() {
        this.timeout(15000)
        avifSource = await sharp(path.resolve(__dirname, 'test.jpg')).resize(400).avif({chromaSubsampling: '4:2:0'}).toBuffer()
    })
    const imageServer = http.createServer((req, res) => {
        if ((req.url || '').endsWith('.avif')) {
            res.writeHead(200, {'content-type': 'image/avif'})
            res.end(avifSource)
            return
        }
        fs.createReadStream(path.resolve(__dirname, 'test.jpg')).pipe(res)
    })

    before((done) => { server.listen(0, 'localhost', () => { port = (server.address() as any).port; done() }) })
    after((done) => { server.close(done) })
    before((done) => {
        imageServer.listen(0, 'localhost', () => {
            imagePort = (imageServer.address() as any).port
            pointHealthyProfileAt(`http://localhost:${ imagePort }`)
            done()
        })
    })
    after((done) => { imageServer.close(done) })

    const fullChroma = () => sharp(path.resolve(__dirname, 'test.jpg')).resize(90)
        .avif({chromaSubsampling: '4:4:4'}).toBuffer()

    const proxyKey = (source: string, width: number) => getImageKey('U' + multihash.toB58String(multihash.encode(
        createHash('sha1').update(source).digest(), 'sha1')), {width, mode: ScalingMode.Fit, format: OutputFormat.AVIF} as any)

    it('reads the AV1 profile only from AVIF bytes', async function() {
        this.timeout(15000)
        const jpeg = fs.readFileSync(path.resolve(__dirname, 'test.jpg'))
        const high = await fullChroma()
        const main = await sharp(jpeg).resize(90).avif({chromaSubsampling: '4:2:0'}).toBuffer()
        assert.equal(isHighProfileAvif(high), true)
        assert.equal(isHighProfileAvif(main), false)
        assert.equal(isHighProfileAvif(jpeg), false)
        assert.equal(isHighProfileAvif(await sharp(jpeg).webp().toBuffer()), false)
        assert.equal(isHighProfileAvif(high.subarray(0, 20)), false, 'a head cut before av1C reads as false')
        assert.equal(isHighProfileAvif(Buffer.concat([main, Buffer.from([0x61, 0x76, 0x31, 0x43, 0x81, 0x20])])), false,
            'bytes in the image data that spell a High av1C by chance are not read')
        // a box before meta whose bytes spell mdat must not end the search early
        const ftypSize = high.readUInt32BE(0)
        const free = Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.from('freemdat\0\0\0\0', 'latin1')])
        assert.equal(isHighProfileAvif(Buffer.concat([high.subarray(0, ftypSize), free, high.subarray(ftypSize)])), true,
            'the av1C in meta is read whatever comes before it')
        assert.equal(isHighProfileAvif(Buffer.alloc(0)), false)
    })

    it('reads an image with transparency as High when either of its av1C boxes is', async function() {
        const alpha = await sharp({create: {width: 90, height: 90, channels: 4, background: {r: 200, g: 10, b: 10, alpha: 0.5}}})
            .avif({chromaSubsampling: '4:4:4'}).toBuffer()
        const boxes: number[] = []
        for (let at = alpha.indexOf('av1C'); at >= 0; at = alpha.indexOf('av1C', at + 4)) { boxes.push(at) }
        assert.equal(boxes.length, 2, 'colour and alpha each have an av1C')
        assert.deepEqual(boxes.map((at) => alpha[at + 5] >> 5).sort(), [0, 1], 'the alpha plane is Main, the colour plane High')
        assert.equal(isHighProfileAvif(alpha), true)
        // libheif may write the alpha plane's box first (seen with other builds): swap the two profiles
        const alphaFirst = Buffer.from(alpha)
        const [a, b] = boxes
        const pa = alphaFirst[a + 5]
        alphaFirst[a + 5] = alphaFirst[b + 5]
        alphaFirst[b + 5] = pa
        assert.equal(alphaFirst[a + 5] >> 5, 0, 'the first av1C now reads as Main')
        assert.equal(isHighProfileAvif(alphaFirst), true)
        const main = await sharp({create: {width: 90, height: 90, channels: 4, background: {r: 200, g: 10, b: 10, alpha: 0.5}}})
            .avif({chromaSubsampling: '4:2:0'}).toBuffer()
        assert.equal(isHighProfileAvif(main), false)
    })

    it('renders proxied AVIF in the Main profile (4:2:0)', async function() {
        this.slow(3000)
        this.timeout(15000)
        const source = `http://localhost:${ imagePort }/main-profile-${ Date.now() }.jpg`
        const variantUrl = `http://localhost:${ port }/p/${ base58Enc(source) }?width=110&mode=fit`
        // the first AVIF request for a size answers WebP (#94); the second renders AVIF
        const first = await needle('get', variantUrl, null, {headers: AVIF_ACCEPT})
        assert.equal(first.headers['content-type'], 'image/webp')
        const res = await needle('get', variantUrl, null, {headers: AVIF_ACCEPT})
        try {
            assert.equal(res.statusCode, 200)
            assert.equal(res.headers['content-type'], 'image/avif')
            assert.equal(av1Profile(res.body), 0, 'a 4:4:4 AVIF is the High profile, which many Android phones cannot decode')
        } finally {
            try { await storeRemove(proxyStore, proxyKey(source, 110)) } catch (_e) { /* best effort */ }
        }
    })

    it('re-renders a stored 4:4:4 AVIF variant in the Main profile and stores that in its place', async function() {
        this.slow(3000)
        this.timeout(15000)
        const source = `http://localhost:${ imagePort }/stored-high-${ Date.now() }.jpg`
        const key = proxyKey(source, 90)
        const stale = await fullChroma()
        assert.equal(av1Profile(stale), 1, 'fixture is the High profile')
        await storeWrite(proxyStore, key, stale)
        try {
            const res = await needle('get', `http://localhost:${ port }/p/${ base58Enc(source) }?width=90&mode=fit`, null, {headers: AVIF_ACCEPT})
            assert.equal(res.statusCode, 200)
            assert.equal(av1Profile(res.body), 0, 'the stored High profile copy must not be served')
            assert.equal(av1Profile(await readStream(proxyStore.createReadStream(key))), 0, 'and the store now holds the Main profile render')
        } finally {
            try { await storeRemove(proxyStore, key) } catch (_e) { /* best effort */ }
        }
    })

    it('repairs a stored 4:4:4 variant from its own bytes when the original cannot be fetched', async function() {
        this.slow(3000)
        this.timeout(15000)
        // nothing at this source: the stored variant is the only copy of the image
        const source = `http://review.invalid/only-stored-${ Date.now() }.jpg`
        const key = proxyKey(source, 90)
        const stale = await fullChroma()
        await storeWrite(proxyStore, key, stale)
        try {
            const res = await needle('get', `http://localhost:${ port }/p/${ base58Enc(source) }?width=90&mode=fit`, null, {headers: AVIF_ACCEPT})
            assert.equal(res.statusCode, 200)
            assert.equal(av1Profile(res.body), 0, 'served in the Main profile')
            const want = await sharp(stale).metadata()
            const got = await sharp(res.body).metadata()
            assert.deepEqual([got.width, got.height], [want.width, want.height], 'the stored image itself, not the default placeholder')
            assert.equal(res.headers['cache-control'], 'public,max-age=31536000,immutable')
            assert.equal(av1Profile(await readStream(proxyStore.createReadStream(key))), 0, 'and stored in place')
        } finally {
            try { await storeRemove(proxyStore, key) } catch (_e) { /* best effort */ }
        }
    })

    it('stores a repair even when the request budget ran out during the conversion', async function() {
        this.slow(3000)
        this.timeout(15000)
        const key = `avif-repair-budget-${ Date.now() }`
        const stale = await fullChroma()
        await storeWrite(proxyStore, key, stale)
        const stream = new PassThrough()
        stream.end(stale)
        // the read gets a live budget; any store call after it finds the request budget spent
        let calls = 0
        const storeSignal = () => (calls++ === 0 ? AbortSignal.timeout(5000) : AbortSignal.abort())
        try {
            const out = await mainProfileVariant(repairCtx(), proxyStore, key, storedVariant(stale, stream), storeSignal)
            assert(out, 'the stored bytes were read')
            assert.equal(out!.deferred, false)
            assert.equal(av1Profile(await readStream(out!.variant.stream)), 0)
            assert.equal(av1Profile(await readStream(proxyStore.createReadStream(key))), 0,
                'the repair must be written back, or every later hit converts it again')
        } finally {
            try { await storeRemove(proxyStore, key) } catch (_e) { /* best effort */ }
        }
    })

    it('serves a stored 4:4:4 variant uncached when no encode slot is free, and repairs it later', async function() {
        this.slow(3000)
        this.timeout(15000)
        const source = `http://localhost:${ imagePort }/busy-${ Date.now() }.jpg`
        const key = proxyKey(source, 90)
        const stale = await fullChroma()
        await storeWrite(proxyStore, key, stale)
        const url = `http://localhost:${ port }/p/${ base58Enc(source) }?width=90&mode=fit`
        // 90x90 is under the size the encode gate applies to a fresh render: the repair is gated anyway
        const release = await holdAllSlots()
        try {
            const started = Date.now()
            const res = await needle('get', url, null, {headers: AVIF_ACCEPT})
            assert(Date.now() - started < 2000, 'the hit does not wait for a slot')
            assert.equal(res.statusCode, 200, 'a busy encoder must not turn a stored hit into a 503')
            assert.ok(Buffer.from(res.body).equals(stale), 'the stored bytes are served as before')
            assert.equal(res.headers['cache-control'], DEFERRED_CACHE_CONTROL, 'and kept out of every cache in front')
            const again = await needle('get', url, null, {headers: {...AVIF_ACCEPT, 'if-none-match': res.headers.etag as string}})
            assert.equal(again.statusCode, 200, 'never a 304 that tells a client to keep the High profile copy')
            assert.ok((await readStream(proxyStore.createReadStream(key))).equals(stale), 'the stored copy is kept for a later repair')
        } finally {
            await release()
        }
        try {
            const later = await needle('get', url, null, {headers: AVIF_ACCEPT})
            assert.equal(later.statusCode, 200)
            assert.equal(av1Profile(later.body), 0, 'repaired once a slot is free')
            assert.equal(later.headers['cache-control'], 'public,max-age=31536000,immutable')
        } finally {
            try { await storeRemove(proxyStore, key) } catch (_e) { /* best effort */ }
        }
    })

    it('serves a stored 4:4:4 avatar uncached when no encode slot is free', async function() {
        this.slow(3000)
        this.timeout(15000)
        const key = getImageKey(getUrlHashKey(mockProfiles.healthy.metadata.profile.profile_image),
            {width: 64, height: 64, mode: ScalingMode.Cover, format: OutputFormat.AVIF} as any)
        const stale = await fullChroma()
        await storeWrite(proxyStore, key, stale)
        const release = await holdAllSlots()
        try {
            const res = await needle('get', `http://localhost:${ port }/u/healthy/avatar/64`, null, {headers: AVIF_ACCEPT})
            assert.equal(res.statusCode, 200)
            assert.ok(Buffer.from(res.body).equals(stale))
            assert.equal(res.headers['cache-control'], DEFERRED_CACHE_CONTROL)
        } finally {
            await release()
            try { await storeRemove(proxyStore, key) } catch (_e) { /* best effort */ }
        }
    })

    it('does not queue a repair when every slot was taken during its read', async function() {
        this.timeout(15000)
        resetRepairState()
        const stale = await fullChroma()
        const stream = new PassThrough()
        const ctx = repairCtx()
        const pending = mainProfileVariant(ctx, proxyStore, `avif-repair-late-busy-${ Date.now() }`, storedVariant(stale, stream), () => undefined)
        const release = await holdAllSlots()
        try {
            stream.end(stale)
            const out = await Promise.race([pending, new Promise((resolve) => setTimeout(() => resolve('waited'), 3000))])
            assert.notEqual(out, 'waited', 'the repair must not wait for a slot')
            assert.equal((out as any).deferred, true)
            assert.ok((await readStream((out as any).variant.stream)).equals(stale))
            assert.deepEqual(ctx.tags, [{repaired_variant: 'avif_high_profile_busy'}])
        } finally {
            await release()
            await pending
        }
    })

    it('runs one repair per key: a hit while it runs is served as stored', async function() {
        this.slow(3000)
        this.timeout(15000)
        resetRepairState()
        const key = `avif-repair-once-${ Date.now() }`
        const stale = await fullChroma()
        await storeWrite(proxyStore, key, stale)
        const first = new PassThrough()
        const second = new PassThrough()
        second.end(stale)
        try {
            const running = mainProfileVariant(repairCtx(), proxyStore, key, storedVariant(stale, first), () => undefined)
            const ctx = repairCtx()
            const meanwhile = await mainProfileVariant(ctx, proxyStore, key, storedVariant(stale, second), () => undefined)
            assert.equal(meanwhile!.deferred, true)
            assert.deepEqual(ctx.tags, [{repaired_variant: 'avif_high_profile_in_flight'}])
            first.end(stale)
            const done = await running
            assert.equal(done!.deferred, false)
            assert.equal(av1Profile(await readStream(done!.variant.stream)), 0)
        } finally {
            try { await storeRemove(proxyStore, key) } catch (_e) { /* best effort */ }
        }
    })

    it('never writes a repair over a variant replaced or removed while it ran', async function() {
        this.slow(3000)
        this.timeout(15000)
        resetRepairState()
        const stale = await fullChroma()
        const fresh = await sharp(path.resolve(__dirname, 'test.jpg')).resize(90).avif({chromaSubsampling: '4:2:0'}).toBuffer()
        const replacedKey = `avif-repair-replaced-${ Date.now() }`
        const removedKey = `avif-repair-removed-${ Date.now() }`
        await storeWrite(proxyStore, replacedKey, stale)
        await storeWrite(proxyStore, removedKey, stale)
        try {
            const a = new PassThrough()
            const b = new PassThrough()
            const replacing = mainProfileVariant(repairCtx(), proxyStore, replacedKey, storedVariant(stale, a), () => undefined)
            const removing = mainProfileVariant(repairCtx(), proxyStore, removedKey, storedVariant(stale, b), () => undefined)
            // an invalidation lands while the repairs read: one key is re-rendered, the other only removed
            await storeRemove(proxyStore, replacedKey)
            await storeWrite(proxyStore, replacedKey, fresh)
            await storeRemove(proxyStore, removedKey)
            a.end(stale)
            b.end(stale)
            const [x, y] = await Promise.all([replacing, removing])
            assert.equal(av1Profile(await readStream(x!.variant.stream)), 0, 'this request still gets a Main profile image')
            assert.equal(x!.deferred, true, 'but no cache may keep a conversion of bytes the key no longer holds')
            assert.equal(y!.deferred, true)
            assert.equal(av1Profile(await readStream(y!.variant.stream)), 0)
            assert.ok((await readStream(proxyStore.createReadStream(replacedKey))).equals(fresh), 'the fresh render survives')
            await assert.rejects(readStream(proxyStore.createReadStream(removedKey)), 'the removed variant stays removed')
        } finally {
            for (const key of [replacedKey, removedKey]) {
                try { await storeRemove(proxyStore, key) } catch (_e) { /* best effort */ }
            }
        }
    })

    it('lets go of a hit when the write-back stalls past its store budget', async function() {
        this.timeout(15000)
        resetRepairState()
        const stale = await fullChroma()
        const stream = new PassThrough()
        stream.end(stale)
        // a store whose conditional replace never answers (a stalled disk)
        const stalled: any = Object.create(proxyStore)
        stalled.replaceIfUnchanged = () => new Promise<boolean>(() => undefined)
        const started = Date.now()
        const out = await mainProfileVariant(repairCtx(), stalled, `avif-repair-stalled-${ Date.now() }`, storedVariant(stale, stream), () => undefined)
        assert(Date.now() - started < 3000, 'released at the store budget')
        assert.equal(av1Profile(await readStream(out!.variant.stream)), 0, 'and still served the conversion')
        assert.equal(out!.deferred, true, 'uncached: an invalidation may have landed while the write hung')
    })

    it('does not try again for a while a variant that failed to convert, and serves it uncached', async function() {
        this.timeout(15000)
        resetRepairState()
        const key = `avif-repair-broken-${ Date.now() }`
        const stale = await fullChroma()
        // the head is intact, the image data is not
        const broken = Buffer.concat([stale.subarray(0, stale.length - 200), Buffer.alloc(200, 0xff)])
        const truncated = stale.subarray(0, Math.max(400, stale.length - 600))
        await storeWrite(proxyStore, key, truncated)
        try {
            for (const bytes of [truncated, broken]) {
                resetRepairState()
                const once = new PassThrough()
                once.end(bytes)
                const ctx = repairCtx()
                const out = await mainProfileVariant(ctx, proxyStore, key, storedVariant(bytes, once), () => undefined)
                if (!ctx.tags.some((t: any) => t.repaired_variant === 'avif_high_profile_failed')) { continue }
                assert.equal(out!.deferred, true)
                assert.ok((await readStream(out!.variant.stream)).equals(bytes), 'the stored bytes are served')
                const unread = new PassThrough()
                const again = repairCtx()
                const second = await mainProfileVariant(again, proxyStore, key, storedVariant(bytes, unread), () => undefined)
                assert.deepEqual(again.tags, [{repaired_variant: 'avif_high_profile_failed_before'}])
                assert.equal(second!.deferred, true)
                assert.equal(second!.variant.stream, unread, 'served from the store without being read into memory')
                return
            }
            assert.fail('no fixture made the conversion fail')
        } finally {
            try { await storeRemove(proxyStore, key) } catch (_e) { /* best effort */ }
        }
    })

    it('serves a stored variant larger than the repair budget as stored, without reading it', async function() {
        resetRepairState()
        const stale = await fullChroma()
        const stream = new PassThrough()
        const ctx = repairCtx()
        const out = await mainProfileVariant(ctx, proxyStore, `avif-repair-large-${ Date.now() }`, storedVariant(stale, stream),
            () => undefined, undefined, {storedSize: REPAIR_MAX_BYTES + 1})
        assert.equal(out!.deferred, true)
        assert.equal(out!.variant.stream, stream)
        assert.deepEqual(ctx.tags, [{repaired_variant: 'avif_high_profile_too_large'}])
    })

    it('stops reading for a client that left, rather than treating it as a miss', async function() {
        resetRepairState()
        const stale = await fullChroma()
        const stream = new PassThrough()
        const res: any = new EventEmitter()
        res.writableEnded = false
        const pending = mainProfileVariant(repairCtx(res), proxyStore, `avif-repair-gone-${ Date.now() }`, storedVariant(stale, stream), () => undefined)
        stream.write(stale.subarray(0, 100))
        res.emit('close')
        await assert.rejects(pending, (err: any) => isEncodeAborted(err))
        assert.equal(stream.destroyed, true, 'the stored stream is closed')
    })

    it('serves a legacy request the conversion but never stores it', async function() {
        this.slow(3000)
        this.timeout(15000)
        const source = `http://localhost:${ imagePort }/legacy-${ Date.now() }.jpg`
        const key = proxyKey(source, 90)
        const stale = await fullChroma()
        await storeWrite(proxyStore, key, stale)
        try {
            const res = await needle('get', `http://localhost:${ port }/p/${ base58Enc(source) }?width=90&mode=fit&_src=legacy`, null, {headers: AVIF_ACCEPT})
            assert.equal(res.statusCode, 200)
            assert.equal(av1Profile(res.body), 0)
            assert.ok((await readStream(proxyStore.createReadStream(key))).equals(stale), 'a legacy request leaves the store untouched')
        } finally {
            try { await storeRemove(proxyStore, key) } catch (_e) { /* best effort */ }
        }
    })

    it('converts a stored 4:4:4 match variant straight to what a client without AVIF takes, without repairing it first', async function() {
        this.slow(3000)
        this.timeout(15000)
        const source = `http://localhost:${ imagePort }/match-fallback-${ Date.now() }.jpg`
        const key = getImageKey('U' + multihash.toB58String(multihash.encode(createHash('sha1').update(source).digest(), 'sha1')),
            {width: 90, mode: ScalingMode.Fit, format: OutputFormat.Match} as any)
        const stale = await fullChroma()
        await storeWrite(proxyStore, key, stale)
        try {
            const res = await needle('get', `http://localhost:${ port }/p/${ base58Enc(source) }?width=90&mode=fit&format=match`, null,
                {headers: {accept: 'image/jpeg,image/png'}})
            assert.equal(res.statusCode, 200)
            assert.notEqual(res.headers['content-type'], 'image/avif')
            assert.ok((await readStream(proxyStore.createReadStream(key))).equals(stale), 'no AVIF repair ran for this client')
        } finally {
            try { await storeRemove(proxyStore, key) } catch (_e) { /* best effort */ }
        }
    })

    it('keeps an AVIF source in the Main profile when a match render stays AVIF', async function() {
        this.slow(3000)
        this.timeout(15000)
        const source = `http://localhost:${ imagePort }/match-${ Date.now() }.avif`
        const res = await needle('get', `http://localhost:${ port }/p/${ base58Enc(source) }?width=110&mode=fit&format=match`, null, {headers: {accept: '*/*'}})
        try {
            assert.equal(res.statusCode, 200)
            assert.equal(res.headers['content-type'], 'image/avif', 'a client naming no image type keeps the AVIF source format')
            assert.equal(av1Profile(res.body), 0, 'sharp re-encodes a kept AVIF with its 4:4:4 default unless told otherwise')
        } finally {
            const key = getImageKey('U' + multihash.toB58String(multihash.encode(createHash('sha1').update(source).digest(), 'sha1')),
                {width: 110, mode: ScalingMode.Fit, format: OutputFormat.Match} as any)
            try { await storeRemove(proxyStore, key) } catch (_e) { /* best effort */ }
        }
    })

    it('keeps an AVIF avatar source in the Main profile on a match render', async function() {
        this.slow(3000)
        this.timeout(15000)
        const profile = mockProfiles.healthy.metadata.profile
        const before = profile.profile_image
        profile.profile_image = `http://localhost:${ imagePort }/avatar-${ Date.now() }.avif`
        const key = getImageKey(getUrlHashKey(profile.profile_image), {width: 96, height: 96, mode: ScalingMode.Cover, format: OutputFormat.Match} as any)
        try {
            const res = await needle('get', `http://localhost:${ port }/u/healthy/avatar/96`, null, {headers: {accept: '*/*'}})
            assert.equal(res.statusCode, 200)
            assert.equal(res.headers['content-type'], 'image/avif')
            assert.equal(av1Profile(res.body), 0)
        } finally {
            try { await storeRemove(proxyStore, key) } catch (_e) { /* best effort */ }
            profile.profile_image = before
        }
    })

    it('closes the stored stream of an avatar it repairs', async function() {
        this.slow(3000)
        this.timeout(15000)
        const key = getImageKey(getUrlHashKey(mockProfiles.healthy.metadata.profile.profile_image),
            {width: 112, height: 112, mode: ScalingMode.Cover, format: OutputFormat.AVIF} as any)
        // longer than the 16 KB head and the stream buffers, so the store stream is still open when the head is read
        const large = padded(await fullChroma())
        await storeWrite(proxyStore, key, large)
        const realCreate = proxyStore.createReadStream
        const opened: any[] = []
        ;(proxyStore as any).createReadStream = function(this: any, ...args: any[]) {
            const stream = (realCreate as any).apply(this, args)
            const opts = args[0]
            if ((typeof opts === 'string' ? opts : opts && opts.key) === key) { opened.push(stream) }
            return stream
        }
        try {
            const res = await needle('get', `http://localhost:${ port }/u/healthy/avatar/112`, null, {headers: AVIF_ACCEPT})
            assert.equal(res.statusCode, 200)
            assert.equal(av1Profile(res.body), 0)
            assert(opened.length > 0, 'the stored variant was read')
            assert(opened.every((s) => s.destroyed), 'every stream opened on the discarded variant is closed')
        } finally {
            ;(proxyStore as any).createReadStream = realCreate
            try { await storeRemove(proxyStore, key) } catch (_e) { /* best effort */ }
        }
    })

    it('closes the stored stream of an avatar it answers 304 for', async function() {
        this.slow(3000)
        this.timeout(15000)
        const key = getImageKey(getUrlHashKey(mockProfiles.healthy.metadata.profile.profile_image),
            {width: 114, height: 114, mode: ScalingMode.Cover, format: OutputFormat.AVIF} as any)
        // a Main profile variant (served, not repaired), longer than the head read and its buffers
        const large = padded(await sharp(path.resolve(__dirname, 'test.jpg')).resize(90).avif({chromaSubsampling: '4:2:0'}).toBuffer())
        await storeWrite(proxyStore, key, large)
        const url = `http://localhost:${ port }/u/healthy/avatar/114`
        const realCreate = proxyStore.createReadStream
        const opened: any[] = []
        try {
            const first = await needle('get', url, null, {headers: AVIF_ACCEPT})
            assert.equal(first.statusCode, 200)
            ;(proxyStore as any).createReadStream = function(this: any, ...args: any[]) {
                const stream = (realCreate as any).apply(this, args)
                const opts = args[0]
                if ((typeof opts === 'string' ? opts : opts && opts.key) === key) { opened.push(stream) }
                return stream
            }
            const again = await needle('get', url, null, {headers: {...AVIF_ACCEPT, 'if-none-match': first.headers.etag as string}})
            assert.equal(again.statusCode, 304)
            assert(opened.length > 0, 'the stored variant was opened')
            assert(opened.every((s) => s.destroyed), 'a 304 closes the store stream it opened')
        } finally {
            ;(proxyStore as any).createReadStream = realCreate
            try { await storeRemove(proxyStore, key) } catch (_e) { /* best effort */ }
        }
    })

    it('renders avatars in the Main profile and repairs a stored 4:4:4 one', async function() {
        this.slow(3000)
        this.timeout(15000)
        const url = `http://localhost:${ port }/u/healthy/avatar/128`
        const key = getImageKey(getUrlHashKey(mockProfiles.healthy.metadata.profile.profile_image),
            {width: 128, height: 128, mode: ScalingMode.Cover, format: OutputFormat.AVIF} as any)
        try {
            const fresh = await needle('get', url, null, {headers: AVIF_ACCEPT})
            assert.equal(fresh.statusCode, 200)
            assert.equal(fresh.headers['content-type'], 'image/avif')
            assert.equal(av1Profile(fresh.body), 0, 'a fresh avatar render is the Main profile')
            await storeWrite(proxyStore, key, await fullChroma())
            const repaired = await needle('get', url, null, {headers: AVIF_ACCEPT})
            assert.equal(repaired.statusCode, 200)
            assert.equal(av1Profile(repaired.body), 0, 'a stored High profile avatar must not be served')
        } finally {
            try { await storeRemove(proxyStore, key) } catch (_e) { /* best effort */ }
        }
    })

    it('renders covers in the Main profile and repairs a stored 4:4:4 one', async function() {
        this.slow(3000)
        this.timeout(15000)
        const url = `http://localhost:${ port }/u/healthy/cover`
        // the cover's fixed box (cover.ts COVER_WIDTH x COVER_HEIGHT)
        const key = getImageKey(getUrlHashKey(mockProfiles.healthy.metadata.profile.cover_image),
            {width: 1344, height: 240, mode: ScalingMode.Fit, format: OutputFormat.AVIF} as any)
        try {
            const fresh = await needle('get', url, null, {headers: AVIF_ACCEPT})
            assert.equal(fresh.statusCode, 200)
            assert.equal(fresh.headers['content-type'], 'image/avif')
            assert.equal(av1Profile(fresh.body), 0, 'a fresh cover render is the Main profile')
            await storeWrite(proxyStore, key, await fullChroma())
            const repaired = await needle('get', url, null, {headers: AVIF_ACCEPT})
            assert.equal(repaired.statusCode, 200)
            assert.equal(av1Profile(repaired.body), 0, 'a stored High profile cover must not be served')
        } finally {
            try { await storeRemove(proxyStore, key) } catch (_e) { /* best effort */ }
        }
    })
})
