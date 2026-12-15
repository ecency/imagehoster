import 'mocha'
import assert from 'assert'
import * as http from 'http'
import needle from 'needle'
import * as path from 'path'
import * as fs from 'fs'
import sharp from 'sharp'

import {app} from './../src/app'
import {base58Enc} from './../src/utils'

describe('proxy formats', function() {
    let port: number
    let imagePort: number
    const server = http.createServer(app.callback())

    let serveFile = 'test.jpg'
    const imageServer = http.createServer((req, res) => {
        const filePath = path.resolve(__dirname, serveFile)
        if (fs.existsSync(filePath)) {
            fs.createReadStream(filePath).pipe(res)
        } else {
            res.writeHead(404)
            res.end()
        }
    })

    before((done) => {
        server.listen(0, 'localhost', () => {
            port = (server.address() as any).port
            done()
        })
    })
    before((done) => {
        imageServer.listen(0, 'localhost', () => {
            imagePort = (imageServer.address() as any).port
            done()
        })
    })
    after((done) => { server.close(done) })
    after((done) => { imageServer.close(done) })

    // AVIF sources, generated so no binary fixture has to be committed
    const avifFile = 'generated-test.avif'
    const avifAlphaFile = 'generated-alpha.avif'
    const alphaPngFile = 'generated-alpha.png'
    before(async function() {
        this.timeout(30000)
        await sharp(path.resolve(__dirname, 'test.jpg'))
            .resize(120)
            .avif({quality: 50, effort: 0})
            .toFile(path.resolve(__dirname, avifFile))
        await sharp({create: {
            width: 60, height: 60, channels: 4,
            background: {r: 0, g: 128, b: 255, alpha: 0.5},
        }}).avif({quality: 50, effort: 0}).toFile(path.resolve(__dirname, avifAlphaFile))
        await sharp({create: {
            width: 60, height: 60, channels: 4,
            background: {r: 0, g: 128, b: 255, alpha: 0},
        }}).png().toFile(path.resolve(__dirname, alphaPngFile))
    })
    after(() => {
        for (const file of [avifFile, avifAlphaFile, alphaPngFile]) {
            try { fs.unlinkSync(path.resolve(__dirname, file)) } catch (_e) { /* best effort */ }
        }
    })

    beforeEach(() => { serveFile = 'test.jpg' })

    it('should output WebP when requested', async function() {
        this.slow(2000)
        this.timeout(10000)
        const imageUrl = base58Enc(`http://localhost:${imagePort}/webp-test.jpg`)
        const res = await needle('get',
            `http://localhost:${port}/p/${imageUrl}?width=100&format=webp`)
        assert.equal(res.statusCode, 200)
        const meta = await sharp(res.body).metadata()
        assert.equal(meta.format, 'webp')
        assert.equal(meta.width, 100)
    })

    it('should output JPEG when requested', async function() {
        this.slow(2000)
        this.timeout(10000)
        const imageUrl = base58Enc(`http://localhost:${imagePort}/jpeg-test.jpg`)
        const res = await needle('get',
            `http://localhost:${port}/p/${imageUrl}?width=200&format=jpeg`)
        assert.equal(res.statusCode, 200)
        const meta = await sharp(res.body).metadata()
        assert.equal(meta.format, 'jpeg')
        assert.equal(meta.width, 200)
    })

    it('should flatten transparency onto white when JPEG is requested', async function() {
        this.slow(2000)
        this.timeout(10000)
        serveFile = alphaPngFile
        const imageUrl = base58Enc(`http://localhost:${imagePort}/alpha-to-jpeg.png`)
        const res = await needle('get',
            `http://localhost:${port}/p/${imageUrl}?width=40&format=jpeg`)
        assert.equal(res.statusCode, 200)
        const {data, info} = await sharp(res.body).raw().toBuffer({resolveWithObject: true})
        assert.equal(info.channels, 3)
        // JPEG has no alpha: without flattening, libvips composites the
        // transparent pixels onto black
        for (let i = 0; i < 3; i++) {
            assert.ok(data[i] > 245, `channel ${i} of the corner pixel is ${data[i]}, expected white`)
        }
    })

    it('should output PNG when requested', async function() {
        this.slow(2000)
        this.timeout(10000)
        serveFile = 'test.png'
        const imageUrl = base58Enc(`http://localhost:${imagePort}/png-test.png`)
        const res = await needle('get',
            `http://localhost:${port}/p/${imageUrl}?width=50&format=png`)
        assert.equal(res.statusCode, 200)
        const meta = await sharp(res.body).metadata()
        assert.equal(meta.format, 'png')
        assert.equal(meta.width, 50)
    })

    it('should preserve format with mode=match', async function() {
        this.slow(2000)
        this.timeout(10000)
        const imageUrl = base58Enc(`http://localhost:${imagePort}/match-test.jpg`)
        const res = await needle('get',
            `http://localhost:${port}/p/${imageUrl}?width=100&format=match`)
        assert.equal(res.statusCode, 200)
        const meta = await sharp(res.body).metadata()
        assert.equal(meta.format, 'jpeg')
    })

    // The CDN appends `_acc=avif|webp|0` to negotiated URLs so each Accept group gets
    // its own cache entry (see "Cloudflare" in CLAUDE.md). The tag never changes what
    // the origin renders, and a tag that disagrees with the client's own Accept group
    // is answered `no-store`: otherwise a client could warm the key another group is
    // rewritten to (`?_acc=0` with an AVIF Accept caches AVIF for JPEG-only clients).
    const AVIF_ACCEPT = 'image/avif,image/webp,*/*'
    const OLD_ACCEPT = 'image/jpeg,image/png,image/*;q=0.8'
    const tagged = async (query: string, accept: string) => {
        const imageUrl = base58Enc(`http://localhost:${imagePort}/acc-tag-test.jpg`)
        return needle('get', `http://localhost:${port}/p/${imageUrl}?format=match&mode=fit&width=90${query}`, null, {headers: {accept}})
    }

    for (const [accept, tag] of [[AVIF_ACCEPT, 'avif'], ['image/webp,*/*', 'webp'], [OLD_ACCEPT, '0']]) {
        it(`should cache a matching _acc=${tag} tag like the untagged request`, async function() {
            this.slow(2000)
            this.timeout(10000)
            // the first AVIF request for a size answers WebP, short-lived (#94):
            // compare the settled variant
            await tagged('', accept)
            const plain = await tagged('', accept)
            const res = await tagged(`&_acc=${tag}`, accept)
            assert.equal(res.statusCode, 200)
            assert.equal(res.headers['content-type'], plain.headers['content-type'])
            assert.equal(res.headers.etag, plain.headers.etag, 'the same variant')
            assert.equal(res.headers['cache-control'], plain.headers['cache-control'])
            assert.match(String(res.headers['cache-control']), /immutable/)
        })
    }

    for (const [accept, query, why] of [
        [OLD_ACCEPT, '&_acc=avif', 'a JPEG-only client claiming the AVIF group'],
        [AVIF_ACCEPT, '&_acc=0', 'an AVIF client claiming the catch-all group'],
        [AVIF_ACCEPT, '&_acc=webp', 'an AVIF client claiming the WebP group'],
        ['IMAGE/AVIF,*/*', '&_acc=0', 'an upper-case Accept the edge filed as other'],
        ['image/avif;q=0,image/webp,*/*', '&_acc=avif', 'an AVIF q=0 Accept the edge filed as avif'],
        [AVIF_ACCEPT, '&_acc=avif&_acc=avif', 'a repeated tag'],
        [AVIF_ACCEPT, '&_acc=AVIF', 'a tag outside the three values'],
        ['image/avif;q=0.5', '&_acc=x', 'the edge\'s unclassified group, which is never cacheable'],
    ]) {
        it(`should answer no-store for ${why}`, async function() {
            this.slow(2000)
            this.timeout(10000)
            const plain = await tagged('', accept)
            const res = await tagged(query, accept)
            assert.equal(res.statusCode, 200)
            assert.equal(res.headers['content-type'], plain.headers['content-type'], 'still negotiated from Accept')
            assert.equal(res.headers['cache-control'], 'no-cache, no-store')
        })
    }

    // `_acc=0` holds both clients that name no image type (`*/*`, most bots) and
    // ones that list only JPEG/PNG. For an AVIF source the first get the AVIF passed
    // through and the second a JPEG, so an AVIF body must never be cached there.
    it('should not let the catch-all group cache an AVIF source passed through to */*', async function() {
        this.slow(2000)
        this.timeout(10000)
        serveFile = avifFile
        const imageUrl = base58Enc(`http://localhost:${imagePort}/avif-catch-all.avif`)
        const url = `http://localhost:${port}/p/${imageUrl}?format=match&mode=fit&width=100&_acc=0`
        const bot = await needle('get', url, null, {headers: {accept: '*/*'}})
        assert.equal(bot.statusCode, 200)
        assert.equal(bot.headers['content-type'], 'image/avif')
        assert.equal(bot.headers['cache-control'], 'no-cache, no-store')
        const old = await needle('get', url, null, {headers: {accept: OLD_ACCEPT}})
        assert.equal(old.statusCode, 200)
        assert.equal(old.headers['content-type'], 'image/jpeg')
        assert.match(String(old.headers['cache-control']), /immutable/, 'what every client in the group can decode stays cacheable')
    })

    it('should leave an explicit format alone whatever the tag says', async function() {
        this.slow(2000)
        this.timeout(10000)
        const imageUrl = base58Enc(`http://localhost:${imagePort}/acc-tag-test.jpg`)
        const res = await needle('get', `http://localhost:${port}/p/${imageUrl}?format=webp&mode=fit&width=90&_acc=0`,
            null, {headers: {accept: AVIF_ACCEPT}})
        assert.equal(res.statusCode, 200)
        assert.equal(res.headers['content-type'], 'image/webp')
        assert.match(String(res.headers['cache-control']), /immutable/)
    })

    it('should convert an AVIF source for a client that did not accept AVIF', async function() {
        this.slow(2000)
        this.timeout(10000)
        serveFile = avifFile
        const imageUrl = base58Enc(`http://localhost:${imagePort}/avif-no-support.avif`)
        const res = await needle('get',
            `http://localhost:${port}/p/${imageUrl}?width=100`,
            {headers: {accept: 'image/webp,image/apng,image/svg+xml,*/*;q=0.8'}})
        assert.equal(res.statusCode, 200)
        // WebP is advertised, so negotiation lands on WebP before Match is reached
        const meta = await sharp(res.body).metadata()
        assert.equal(meta.format, 'webp')
    })

    it('should convert an AVIF source to JPEG for a client accepting neither AVIF nor WebP', async function() {
        this.slow(2000)
        this.timeout(10000)
        serveFile = avifFile
        const imageUrl = base58Enc(`http://localhost:${imagePort}/avif-old-browser.avif`)
        const res = await needle('get',
            `http://localhost:${port}/p/${imageUrl}?width=100`,
            {headers: {accept: 'image/png,image/jpeg,image/svg+xml,*/*;q=0.8'}})
        assert.equal(res.statusCode, 200)
        assert.equal(res.headers['content-type'], 'image/jpeg')
        const meta = await sharp(res.body).metadata()
        assert.equal(meta.format, 'jpeg')
    })

    it('should keep transparency by falling back to PNG', async function() {
        this.slow(2000)
        this.timeout(10000)
        serveFile = avifAlphaFile
        const imageUrl = base58Enc(`http://localhost:${imagePort}/avif-alpha.avif`)
        const res = await needle('get',
            `http://localhost:${port}/p/${imageUrl}?width=30`,
            {headers: {accept: 'image/png,image/jpeg,*/*;q=0.8'}})
        assert.equal(res.statusCode, 200)
        const meta = await sharp(res.body).metadata()
        assert.equal(meta.format, 'png')
        assert.equal(meta.hasAlpha, true)
    })

    it('should pass an AVIF source through to a client that enumerated no image types', async function() {
        this.slow(2000)
        this.timeout(10000)
        serveFile = avifFile
        const imageUrl = base58Enc(`http://localhost:${imagePort}/avif-bot.avif`)
        const res = await needle('get',
            `http://localhost:${port}/p/${imageUrl}?width=100`,
            {headers: {accept: '*/*'}})
        assert.equal(res.statusCode, 200)
        const meta = await sharp(res.body).metadata()
        assert.equal(meta.format, 'heif')
    })

    it('should not serve a cached AVIF match variant to a client that cannot decode it', async function() {
        this.slow(4000)
        this.timeout(20000)
        serveFile = avifFile
        const imageUrl = base58Enc(`http://localhost:${imagePort}/avif-cached-match.avif`)
        // First request stores the passthrough AVIF under the Match variant key
        const first = await needle('get',
            `http://localhost:${port}/p/${imageUrl}?width=100`,
            {headers: {accept: '*/*'}})
        assert.equal(first.statusCode, 200)
        assert.equal((await sharp(first.body).metadata()).format, 'heif')

        // The cached variant is converted in place, so the origin is not needed
        serveFile = 'this-file-does-not-exist.avif'
        const second = await needle('get',
            `http://localhost:${port}/p/${imageUrl}?width=100`,
            {headers: {accept: 'image/png,image/jpeg,*/*;q=0.8'}})
        assert.equal(second.statusCode, 200)
        const meta = await sharp(second.body).metadata()
        assert.equal(meta.format, 'jpeg')
        assert.equal(meta.width, 100)
    })

    it('should treat a named image type as enumeration even next to a wildcard', async function() {
        this.slow(2000)
        this.timeout(10000)
        serveFile = avifFile
        const imageUrl = base58Enc(`http://localhost:${imagePort}/avif-disabled-wildcard.avif`)
        const res = await needle('get',
            `http://localhost:${port}/p/${imageUrl}?width=100`,
            {headers: {accept: 'image/jpeg,image/*;q=0'}})
        assert.equal(res.statusCode, 200)
        assert.equal((await sharp(res.body).metadata()).format, 'jpeg')
    })

    it('should flatten alpha when the client rejected PNG', async function() {
        this.slow(2000)
        this.timeout(10000)
        serveFile = avifAlphaFile
        const imageUrl = base58Enc(`http://localhost:${imagePort}/avif-alpha-png-rejected.avif`)
        const res = await needle('get',
            `http://localhost:${port}/p/${imageUrl}?width=30`,
            {headers: {accept: 'image/jpeg,image/png;q=0,*/*;q=0.8'}})
        assert.equal(res.statusCode, 200)
        const rejected = await sharp(res.body).metadata()
        assert.equal(rejected.format, 'jpeg')
        assert.equal(rejected.hasAlpha, false)
    })

    it('should flatten alpha when the client will not take PNG', async function() {
        this.slow(2000)
        this.timeout(10000)
        serveFile = avifAlphaFile
        const imageUrl = base58Enc(`http://localhost:${imagePort}/avif-alpha-jpeg-only.avif`)
        const res = await needle('get',
            `http://localhost:${port}/p/${imageUrl}?width=30`,
            {headers: {accept: 'image/jpeg'}})
        assert.equal(res.statusCode, 200)
        const meta = await sharp(res.body).metadata()
        assert.equal(meta.format, 'jpeg')
        assert.equal(meta.hasAlpha, false)
    })

    it('should handle cover scaling mode', async function() {
        this.slow(2000)
        this.timeout(10000)
        const imageUrl = base58Enc(`http://localhost:${imagePort}/cover-test.jpg`)
        const res = await needle('get',
            `http://localhost:${port}/p/${imageUrl}?width=100&height=100&mode=cover`)
        assert.equal(res.statusCode, 200)
        const meta = await sharp(res.body).metadata()
        assert.equal(meta.width, 100)
        assert.equal(meta.height, 100)
    })

    it('should handle fit scaling mode', async function() {
        this.slow(2000)
        this.timeout(10000)
        const imageUrl = base58Enc(`http://localhost:${imagePort}/fit-test.jpg`)
        const res = await needle('get',
            `http://localhost:${port}/p/${imageUrl}?width=100&height=100&mode=fit`)
        assert.equal(res.statusCode, 200)
        const meta = await sharp(res.body).metadata()
        // fit preserves aspect ratio, so one dimension may be smaller
        assert(meta.width! <= 100)
        assert(meta.height! <= 100)
    })

    it('should proxy without resizing at 0x0', async function() {
        this.slow(2000)
        this.timeout(10000)
        const imageUrl = base58Enc(`http://localhost:${imagePort}/passthrough.jpg`)
        const res = await needle('get',
            `http://localhost:${port}/p/${imageUrl}`)
        assert.equal(res.statusCode, 200)
        const meta = await sharp(res.body).metadata()
        assert.equal(meta.format, 'jpeg')
        // Original test.jpg is 1280x853
        assert.equal(meta.width, 1280)
    })

    it('should convert single-frame GIF to requested format', async function() {
        this.slow(2000)
        this.timeout(10000)
        serveFile = 'test.gif'
        const imageUrl = base58Enc(`http://localhost:${imagePort}/single-gif-test.gif`)
        const res = await needle('get',
            `http://localhost:${port}/p/${imageUrl}?width=25&format=webp`)
        assert.equal(res.statusCode, 200)
        const meta = await sharp(res.body).metadata()
        // Single-frame GIF is not animated, so format conversion applies
        assert.equal(meta.format, 'webp')
        assert.equal(meta.width, 25)
    })

    it('should set proper cache headers', async function() {
        this.slow(2000)
        this.timeout(10000)
        const imageUrl = base58Enc(`http://localhost:${imagePort}/cache-test.jpg`)
        const res = await needle('get',
            `http://localhost:${port}/p/${imageUrl}?width=100`)
        assert.equal(res.statusCode, 200)
        assert(res.headers['content-type'], 'should have content-type')
        assert(res.headers['cache-control'], 'should have cache-control')
    })

    it('should enforce max dimension limits', async function() {
        this.slow(2000)
        this.timeout(10000)
        const imageUrl = base58Enc(`http://localhost:${imagePort}/maxdim.jpg`)
        const res = await needle('get',
            `http://localhost:${port}/p/${imageUrl}?width=99999&height=99999`)
        assert.equal(res.statusCode, 200)
        const meta = await sharp(res.body).metadata()
        // Should be clamped to max custom limits (8000x8000), but source is only 1280x853
        assert(meta.width! <= 8000, 'width should be clamped')
        assert(meta.height! <= 8000, 'height should be clamped')
    })
})
