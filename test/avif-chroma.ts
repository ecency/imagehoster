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
import {mainProfileVariant} from './../src/avif-repair'
import {proxyStore} from './../src/common'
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
        const jpeg = fs.readFileSync(path.resolve(__dirname, 'test.jpg'))
        const high = await fullChroma()
        const main = await sharp(jpeg).resize(90).avif({chromaSubsampling: '4:2:0'}).toBuffer()
        assert.equal(isHighProfileAvif(high), true)
        assert.equal(isHighProfileAvif(main), false)
        assert.equal(isHighProfileAvif(jpeg), false)
        assert.equal(isHighProfileAvif(await sharp(jpeg).webp().toBuffer()), false)
        assert.equal(isHighProfileAvif(high.subarray(0, 20)), false, 'a head cut before av1C reads as false')
        assert.equal(isHighProfileAvif(Buffer.alloc(0)), false)
    })

    it('renders proxied AVIF in the Main profile (4:2:0)', async function() {
        this.slow(3000)
        this.timeout(15000)
        const source = `http://localhost:${ imagePort }/main-profile-${ Date.now() }.jpg`
        const res = await needle('get', `http://localhost:${ port }/p/${ base58Enc(source) }?width=110&mode=fit`, null, {headers: AVIF_ACCEPT})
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
        const ctx: any = {log: {warn() { /* quiet */ }, info() { /* quiet */ }}, tag() { /* quiet */ }}
        try {
            const out = await mainProfileVariant(ctx, proxyStore, key, {head: stale.subarray(0, 16384), stream}, {width: 90}, storeSignal)
            assert(out, 'the stored bytes were read')
            assert.equal(av1Profile(await readStream(out!.variant.stream)), 0)
            assert.equal(av1Profile(await readStream(proxyStore.createReadStream(key))), 0,
                'the repair must be written back, or every later hit converts it again')
        } finally {
            try { await storeRemove(proxyStore, key) } catch (_e) { /* best effort */ }
        }
    })

    it('serves and keeps a stored 4:4:4 variant when the encoder is busy, instead of a 503', async function() {
        this.slow(3000)
        this.timeout(15000)
        const source = `http://localhost:${ imagePort }/busy-${ Date.now() }.jpg`
        const key = proxyKey(source, 90)
        const stale = await fullChroma()
        await storeWrite(proxyStore, key, stale)
        const gate = require('./../src/encode-limit')
        const realRunEncode = gate.runEncode
        try {
            gate.runEncode = async () => { const e: any = new Error('busy'); e.name = gate.ENCODE_SHED; throw e }
            const res = await needle('get', `http://localhost:${ port }/p/${ base58Enc(source) }?width=90&mode=fit`, null, {headers: AVIF_ACCEPT})
            assert.equal(res.statusCode, 200, 'a busy encoder must not turn a stored hit into a 503')
            assert.ok(Buffer.from(res.body).equals(stale), 'the stored bytes are served as before')
            assert.ok((await readStream(proxyStore.createReadStream(key))).equals(stale), 'and kept for a later repair')
        } finally {
            gate.runEncode = realRunEncode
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
        // longer than the 16 KB head, so the store stream is still open when the head is read
        const large = await sharp({create: {width: 700, height: 700, channels: 3, background: '#808080', noise: {type: 'gaussian', mean: 128, sigma: 60}}})
            .avif({chromaSubsampling: '4:4:4', quality: 90}).toBuffer()
        assert(large.length > 256 * 1024, 'fixture must outlast the head read and its buffers')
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
        const large = await sharp({create: {width: 700, height: 700, channels: 3, background: '#808080', noise: {type: 'gaussian', mean: 128, sigma: 60}}})
            .avif({chromaSubsampling: '4:2:0', quality: 90}).toBuffer()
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
