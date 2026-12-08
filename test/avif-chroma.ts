import 'mocha'
import assert from 'assert'
import {createHash} from 'crypto'
import * as fs from 'fs'
import * as http from 'http'
import * as multihash from 'multihashes'
import needle from 'needle'
import * as path from 'path'
import sharp from 'sharp'

import {app} from './../src/app'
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
    const imageServer = http.createServer((_req, res) => {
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
