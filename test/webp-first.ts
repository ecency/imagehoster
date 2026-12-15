import 'mocha'
import assert from 'assert'
import * as http from 'http'
import {AddressInfo} from 'net'
import needle from 'needle'
import sharp from 'sharp'

import {app} from './../src/app'
import {encodeLimitStats, withEncodeSlot} from './../src/encode-limit'
import {AVIF_STAND_IN_CACHE_CONTROL} from './../src/served-image'
import {base58Enc} from './../src/utils'

const deferred = () => {
    let release!: () => void
    const promise = new Promise<void>((resolve) => { release = resolve })
    return {promise, release}
}
const tick = () => new Promise((resolve) => setImmediate(resolve))

/** Occupy every encode slot, so the encoder is not free right now. */
async function occupyEncoder() {
    const {limit} = encodeLimitStats()
    const gates = Array.from({length: limit}, deferred)
    const tasks = gates.map((g) => withEncodeSlot(async () => { await g.promise }))
    await tick()
    assert.strictEqual(encodeLimitStats().active, limit)
    return async () => {
        for (const g of gates) { g.release(); await tick() }
        await Promise.all(tasks)
    }
}

const AVIF_ACCEPT = 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
const WEBP_ACCEPT = 'image/webp,image/apng,image/*,*/*;q=0.8'

describe('WebP first for AVIF clients', function() {
    const server = http.createServer(app.callback())
    let jpeg: Buffer
    let fetches = 0
    const imageServer = http.createServer((_req, res) => {
        fetches++
        res.writeHead(200, {'content-type': 'image/jpeg'})
        res.end(jpeg)
    })
    let port = 0
    let imagePort = 0
    let n = 0
    const newSource = () => `http://localhost:${imagePort}/webp-first-${Date.now()}-${n++}.jpg`
    const url = (src: string, query: string) => `http://localhost:${port}/p/${base58Enc(src)}?${query}`
    const get = (u: string, accept: string, headers: {[k: string]: string} = {}) =>
        needle('get', u, null, {follow_max: 0, headers: {accept, ...headers}})
    const typeOf = async (body: Buffer) => (await sharp(body).metadata()).format

    before(async function() {
        jpeg = await sharp({create: {width: 1600, height: 1000, channels: 3, background: {r: 200, g: 90, b: 40}}})
            .jpeg().toBuffer()
        await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve))
        await new Promise<void>((resolve) => imageServer.listen(0, 'localhost', resolve))
        port = (server.address() as AddressInfo).port
        imagePort = (imageServer.address() as AddressInfo).port
    })
    after((done) => { server.close(() => imageServer.close(done)) })

    it('answers WebP, short-lived, on the first AVIF request; AVIF, immutable, on the next with a free encoder', async function() {
        this.timeout(20000)
        const variant = url(newSource(), 'format=match&mode=fit&width=600')

        const first = await get(variant, AVIF_ACCEPT)
        assert.strictEqual(first.statusCode, 200)
        assert.strictEqual(first.headers['content-type'], 'image/webp')
        assert.strictEqual(first.headers['cache-control'], AVIF_STAND_IN_CACHE_CONTROL)
        assert.doesNotMatch(String(first.headers['cache-control']), /immutable/)
        assert.strictEqual((await sharp(first.body).metadata()).width, 600)

        const second = await get(variant, AVIF_ACCEPT)
        assert.strictEqual(second.statusCode, 200)
        assert.strictEqual(second.headers['content-type'], 'image/avif')
        assert.match(String(second.headers['cache-control']), /immutable/)
        assert.strictEqual(await typeOf(second.body), 'heif')
        assert.strictEqual((await sharp(second.body).metadata()).width, 600)

        // stored: the next one is a hit with the same validator
        const third = await get(variant, AVIF_ACCEPT)
        assert.strictEqual(third.headers['content-type'], 'image/avif')
        assert.strictEqual(third.headers['etag'], second.headers['etag'])
    })

    it('serves the stored WebP, short-lived, without queueing a render while the encoder is busy', async function() {
        this.timeout(20000)
        const variant = url(newSource(), 'format=match&mode=fit&width=600')
        const first = await get(variant, AVIF_ACCEPT)
        assert.strictEqual(first.headers['content-type'], 'image/webp')

        const release = await occupyEncoder()
        let busy: any
        try {
            const answer = get(variant, AVIF_ACCEPT)
            busy = await Promise.race([answer, new Promise((resolve) => setTimeout(() => resolve('queued'), 3000))])
            assert.notStrictEqual(busy, 'queued', 'the request waited for an encode slot')
            assert.strictEqual(encodeLimitStats().queued, 0)
        } finally {
            await release()
        }
        assert.strictEqual(busy.statusCode, 200)
        assert.strictEqual(busy.headers['content-type'], 'image/webp')
        assert.strictEqual(busy.headers['cache-control'], AVIF_STAND_IN_CACHE_CONTROL)
        assert.ok(Buffer.compare(busy.body, first.body) === 0, 'the stored WebP bytes')
        assert.strictEqual(busy.headers['etag'], first.headers['etag'])
    })

    it('never confirms the WebP copy once AVIF is stored: its ETag differs', async function() {
        this.timeout(20000)
        const variant = url(newSource(), 'format=match&mode=fit&width=600')
        const first = await get(variant, AVIF_ACCEPT)
        const etag = String(first.headers['etag'])
        assert.ok(etag)
        await get(variant, AVIF_ACCEPT) // renders and stores AVIF
        const again = await get(variant, AVIF_ACCEPT, {'if-none-match': etag})
        assert.strictEqual(again.statusCode, 200)
        assert.strictEqual(again.headers['content-type'], 'image/avif')
        assert.notStrictEqual(again.headers['etag'], etag)
    })

    it('lets a WebP client reuse the stored WebP as an ordinary immutable hit', async function() {
        this.timeout(20000)
        const src = newSource()
        const variant = url(src, 'format=match&mode=fit&width=600')
        const first = await get(variant, AVIF_ACCEPT)
        const before = fetches
        const webp = await get(variant, WEBP_ACCEPT)
        assert.strictEqual(webp.statusCode, 200)
        assert.strictEqual(webp.headers['content-type'], 'image/webp')
        assert.match(String(webp.headers['cache-control']), /immutable/)
        assert.ok(Buffer.compare(webp.body, first.body) === 0, 'the same stored variant')
        assert.strictEqual(fetches, before, 'no new fetch')
    })

    it('renders AVIF at once for an explicit format=avif', async function() {
        this.timeout(20000)
        const res = await get(url(newSource(), 'format=avif&mode=fit&width=600'), AVIF_ACCEPT)
        assert.strictEqual(res.headers['content-type'], 'image/avif')
        assert.match(String(res.headers['cache-control']), /immutable/)
    })

    it('renders AVIF at once for a size below the encode gate', async function() {
        this.timeout(20000)
        const res = await get(url(newSource(), 'format=match&mode=cover&width=100&height=100'), AVIF_ACCEPT)
        assert.strictEqual(res.headers['content-type'], 'image/avif')
        assert.match(String(res.headers['cache-control']), /immutable/)
    })

    it('re-renders the AVIF variant directly on an authenticated invalidate', async function() {
        this.timeout(20000)
        // nothing stored for this size yet, so only the invalidate itself can skip WebP first
        const variant = url(newSource(), 'format=match&mode=fit&width=600')
        const res = await needle('get', variant + '&invalidate=1', null,
            {follow_max: 0, headers: {'accept': AVIF_ACCEPT, 'x-invalidate-key': 'test-invalidate-token'}})
        assert.strictEqual(res.statusCode, 200)
        assert.strictEqual(res.headers['content-type'], 'image/avif')
    })

    it('leaves clients without AVIF as they were', async function() {
        this.timeout(20000)
        const res = await get(url(newSource(), 'format=match&mode=fit&width=600'), WEBP_ACCEPT)
        assert.strictEqual(res.headers['content-type'], 'image/webp')
        assert.match(String(res.headers['cache-control']), /immutable/)
    })
})
