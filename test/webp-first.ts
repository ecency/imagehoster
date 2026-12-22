import 'mocha'
import assert from 'assert'
import config from 'config'
import * as http from 'http'
import {AddressInfo} from 'net'
import needle from 'needle'
import sharp from 'sharp'

import {createHash} from 'crypto'
import multihash from 'multihashes'

import {app} from './../src/app'
import {proxyStore, uploadStore} from './../src/common'
import {AVIF_UPGRADE_FETCH_MS, resetUpgradeState, samePicture, UPGRADE_FAILED_TTL_MS} from './../src/avif-upgrade'
import {MAX_CACHED_ORIGINAL_SIZE} from './../src/constants'
import {encodeLimitStats, withEncodeSlot} from './../src/encode-limit'
import {clearDeadUrl, fetchImageWithFallbacks, isKnownDeadUrl, markDeadUrl} from './../src/fetch-image'
import {encoderProbe, isStillWebp} from './../src/proxy'
import {AVIF_STAND_IN_CACHE_CONTROL} from './../src/served-image'
import {base58Enc, getImageKey, OutputFormat, ScalingMode, storeExists, storeRemove, storeWrite} from './../src/utils'
import {makeAnimatedGif} from './animated-gif-fixture'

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
    let webpSource: Buffer
    let fetches = 0
    /** Set by a test to answer in place of the image server. */
    let respond: ((res: http.ServerResponse) => void) | undefined
    const gif = makeAnimatedGif({width: 200, height: 150, frames: 8, noisy: true})
    const imageServer = http.createServer((req, res) => {
        fetches++
        if (respond) { respond(res); return }
        const u = req.url || ''
        if (u.endsWith('.gif')) { res.writeHead(200, {'content-type': 'image/gif'}); res.end(gif); return }
        if (u.endsWith('.webp')) { res.writeHead(200, {'content-type': 'image/webp'}); res.end(webpSource); return }
        res.writeHead(200, {'content-type': 'image/jpeg'})
        res.end(jpeg)
    })
    const origKeyOf = (src: string) => 'U' + multihash.toB58String(multihash.encode(createHash('sha1').update(src).digest(), 'sha1'))
    let port = 0
    let imagePort = 0
    let n = 0
    const newSource = (ext = 'jpg') => `http://localhost:${imagePort}/webp-first-${Date.now()}-${n++}.${ext}`
    const url = (src: string, query: string) => `http://localhost:${port}/p/${base58Enc(src)}?${query}`
    const get = (u: string, accept: string, headers: {[k: string]: string} = {}) =>
        needle('get', u, null, {follow_max: 0, headers: {accept, ...headers}})
    const typeOf = async (body: Buffer) => (await sharp(body).metadata()).format

    before(async function() {
        jpeg = await sharp({create: {width: 1600, height: 1000, channels: 3, background: {r: 200, g: 90, b: 40}}})
            .jpeg().toBuffer()
        webpSource = await sharp({create: {width: 1600, height: 1000, channels: 3, background: {r: 60, g: 160, b: 90}}})
            .webp().toBuffer()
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

    it('reads the stored WebP once when it answers a repeat request', async function() {
        this.timeout(20000)
        const variant = url(newSource(), 'format=match&mode=fit&width=600')
        assert.strictEqual((await get(variant, AVIF_ACCEPT)).headers['content-type'], 'image/webp')
        const store = proxyStore as any
        const original = store.createReadStream
        let reads = 0
        store.createReadStream = function(...args: any[]) { reads++; return original.apply(this, args) }
        const release = await occupyEncoder()
        let res: any
        try {
            res = await get(variant, AVIF_ACCEPT)
        } finally {
            store.createReadStream = original
            await release()
        }
        assert.strictEqual(res.headers['content-type'], 'image/webp')
        assert.strictEqual(reads, 1, 'one read of the stored WebP')
    })

    it('falls back to the stored WebP when the encoder fills up between the check and the AVIF encode', async function() {
        this.timeout(20000)
        // a WebP original: the busy path has no unresized stand-in for it, only a 503
        const variant = url(newSource('webp'), 'format=match&mode=fit&width=600')
        const first = await get(variant, AVIF_ACCEPT)
        assert.strictEqual(first.headers['content-type'], 'image/webp')
        const release = await occupyEncoder()
        const probe = encoderProbe.freeNow
        encoderProbe.freeNow = () => true // the slot looked free when checked
        let res: any
        try {
            const answer = get(variant, AVIF_ACCEPT)
            res = await Promise.race([answer, new Promise((resolve) => setTimeout(() => resolve('queued'), 3000))])
            assert.notStrictEqual(res, 'queued', 'the upgrade waited for an encode slot')
        } finally {
            encoderProbe.freeNow = probe
            await release()
        }
        assert.strictEqual(res.statusCode, 200)
        assert.strictEqual(res.headers['content-type'], 'image/webp')
        assert.strictEqual(res.headers['cache-control'], AVIF_STAND_IN_CACHE_CONTROL)
        assert.strictEqual(res.headers['etag'], first.headers['etag'])
    })

    it('falls back to the stored WebP when the visitor render allowance refuses the AVIF upgrade', async function() {
        this.timeout(30000)
        const src = newSource()
        const a = {'cf-connecting-ip': '198.51.100.10'}
        const b = {'cf-connecting-ip': '198.51.100.11'}
        const first = await get(url(src, 'format=match&mode=fit&width=600'), AVIF_ACCEPT, a)
        assert.strictEqual(first.headers['content-type'], 'image/webp')
        // visitor b uses up its allowance on other sizes and kinds
        for (const q of ['format=match&mode=fit&width=320', 'format=match&mode=fit&width=800',
            'format=match&mode=fit&width=1024', 'format=match&mode=fit&width=1280',
            'format=jpeg&mode=fit&width=640', 'format=png&mode=fit&width=640']) {
            assert.strictEqual((await get(url(src, q), AVIF_ACCEPT, b)).statusCode, 200, q)
        }
        const res = await get(url(src, 'format=match&mode=fit&width=600'), AVIF_ACCEPT, b)
        assert.strictEqual(res.statusCode, 200)
        assert.strictEqual(res.headers['content-type'], 'image/webp')
        assert.strictEqual(res.headers['cache-control'], AVIF_STAND_IN_CACHE_CONTROL)
        assert.strictEqual(res.headers['etag'], first.headers['etag'])
    })

    it('gives back the render allowance an AVIF upgrade took before it fell back', async function() {
        this.timeout(30000)
        const src = newSource()
        const c = {'cf-connecting-ip': '198.51.100.30'}
        assert.strictEqual((await get(url(src, 'format=match&mode=fit&width=600'), AVIF_ACCEPT, c)).headers['content-type'], 'image/webp')
        const webpKey = getImageKey(origKeyOf(src), {width: 600, mode: ScalingMode.Fit, format: OutputFormat.WEBP} as any)
        const release = await occupyEncoder()
        const probe = encoderProbe.freeNow
        // the slot looks free, and the stored WebP is invalidated meanwhile, so the
        // second run renders the WebP again and reaches the guard itself (the memory
        // store deletes synchronously, inside storeRemove's executor)
        encoderProbe.freeNow = () => { void storeRemove(proxyStore, webpKey); return true }
        const answer = get(url(src, 'format=match&mode=fit&width=600'), AVIF_ACCEPT, c)
        try {
            // the upgrade was shed and the second run's WebP render now waits for a slot
            for (let i = 0; i < 1500 && encodeLimitStats().queued === 0; i++) {
                await new Promise((resolve) => setTimeout(resolve, 10))
            }
            assert.strictEqual(encodeLimitStats().queued, 1, 'the second run queued its WebP render')
        } finally {
            encoderProbe.freeNow = probe
            await release()
            // never leave the request running into the next test
            await answer.catch(() => undefined)
        }
        assert.strictEqual((await answer).statusCode, 200)
        await new Promise((resolve) => setTimeout(resolve, 100)) // holds settle after the response
        // the allowance holds 600 plus three more sizes: the refused upgrade took none of it
        for (const w of [320, 800, 1024]) {
            const res = await get(url(src, `format=match&mode=fit&width=${w}`), AVIF_ACCEPT, c)
            assert.strictEqual(res.statusCode, 200, `width ${w}`)
        }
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

    it('keeps a legacy request, which is never stored, on AVIF with the year lifetime', async function() {
        this.timeout(20000)
        const res = await get(url(newSource(), 'format=match&mode=fit&width=600&_src=legacy'), AVIF_ACCEPT)
        assert.strictEqual(res.statusCode, 200)
        assert.strictEqual(res.headers['content-type'], 'image/avif')
        assert.match(String(res.headers['cache-control']), /immutable/)
    })

    describe('when the original is in no store (#96)', function() {
        const variantOf = (src: string) => url(src, 'format=match&mode=fit&width=600')
        const isStandIn = (res: any, first: any) => {
            assert.strictEqual(res.statusCode, 200)
            assert.strictEqual(res.headers['content-type'], 'image/webp')
            assert.strictEqual(res.headers['cache-control'], AVIF_STAND_IN_CACHE_CONTROL)
            assert.strictEqual(res.headers['etag'], first.headers['etag'])
        }
        /** A source whose WebP is stored and whose original is not. */
        async function webpOnly(ext = 'jpg') {
            const src = newSource(ext)
            const first = await get(variantOf(src), AVIF_ACCEPT)
            assert.strictEqual(first.headers['content-type'], 'image/webp')
            await storeRemove(proxyStore, origKeyOf(src))
            return {src, first, variant: variantOf(src)}
        }

        beforeEach(() => { resetUpgradeState() })
        afterEach(() => { respond = undefined })

        it('fetches an original above the storage cap once more for the AVIF, and stores the AVIF', async function() {
            this.timeout(30000)
            const small = jpeg
            // bytes after the end of the JPEG are ignored by the decoder
            jpeg = Buffer.concat([small, Buffer.alloc(MAX_CACHED_ORIGINAL_SIZE)])
            try {
                const variant = variantOf(newSource())
                const first = await get(variant, AVIF_ACCEPT)
                assert.strictEqual(first.headers['content-type'], 'image/webp')
                assert.strictEqual(first.headers['cache-control'], AVIF_STAND_IN_CACHE_CONTROL)

                const before = fetches
                // as a cache in front revalidates its expired copy
                const second = await get(variant, AVIF_ACCEPT, {'if-none-match': String(first.headers['etag'])})
                assert.strictEqual(second.statusCode, 200)
                assert.strictEqual(second.headers['content-type'], 'image/avif')
                assert.match(String(second.headers['cache-control']), /immutable/)
                assert.notStrictEqual(second.headers['etag'], first.headers['etag'])
                assert.strictEqual(fetches, before + 1, 'one more fetch')

                const third = await get(variant, AVIF_ACCEPT)
                assert.strictEqual(third.headers['content-type'], 'image/avif')
                assert.strictEqual(third.headers['etag'], second.headers['etag'])
                assert.strictEqual(fetches, before + 1, 'a stored hit')
            } finally {
                jpeg = small
            }
        })

        for (const [what, answer] of [
            ['is gone', (res: http.ServerResponse) => { res.writeHead(404); res.end('gone') }],
            ['answers something that is not an image',
                (res: http.ServerResponse) => { res.writeHead(200, {'content-type': 'text/html'}); res.end('<html>hello</html>') }],
            ['answers an image that cannot be decoded',
                (res: http.ServerResponse) => { res.writeHead(200); res.end(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40)])) }],
        ] as Array<[string, (res: http.ServerResponse) => void]>) {
            it(`keeps the stored WebP, leaves the URL usable and does not ask again when the source ${what}`, async function() {
                this.timeout(30000)
                const {src, first, variant} = await webpOnly()
                const sentry = require('./../src/sentry')
                const capture = sentry.captureImageFailure
                const reported: string[] = []
                sentry.captureImageFailure = (kind: string) => { reported.push(kind) }
                respond = answer
                try {
                    const before = fetches
                    isStandIn(await get(variant, AVIF_ACCEPT), first)
                    assert.strictEqual(fetches, before + 1, 'tried once')
                    isStandIn(await get(variant, AVIF_ACCEPT), first)
                    assert.strictEqual(fetches, before + 1, 'not tried again')
                } finally {
                    sentry.captureImageFailure = capture
                }
                assert.deepStrictEqual(reported, [], 'a failed optional upgrade is not an image failure')
                assert.strictEqual(await isKnownDeadUrl(src), false, 'not negative-cached')
                // another size still renders from the source once it is back
                respond = undefined
                const other = await get(url(src, 'format=match&mode=fit&width=320'), WEBP_ACCEPT)
                assert.match(String(other.headers['cache-control']), /immutable/)
            })
        }

        const solid = (width: number, height: number, background: any) =>
            sharp({create: {width, height, channels: 3, background}}).jpeg().toBuffer()
        for (const [what, picture] of [
            ['another picture of the same size', () => solid(1600, 1000, {r: 235, g: 235, b: 235})],
            ['the same picture at a smaller size', () => solid(161, 101, {r: 200, g: 90, b: 40})],
            ['an animation', async () => gif],
        ] as Array<[string, () => Promise<Buffer>]>) {
            it(`keeps the stored WebP when the source now answers ${what}`, async function() {
                this.timeout(20000)
                const {src, first, variant} = await webpOnly()
                const body = await picture()
                respond = (res) => { res.writeHead(200); res.end(body) }
                isStandIn(await get(variant, AVIF_ACCEPT), first)
                const before = fetches
                isStandIn(await get(variant, AVIF_ACCEPT), first)
                assert.strictEqual(fetches, before, 'not tried again')
                const avifKey = getImageKey(origKeyOf(src), {width: 600, mode: ScalingMode.Fit, format: OutputFormat.AVIF} as any)
                assert.strictEqual(await storeExists(proxyStore, avifKey), false, 'nothing stored as the AVIF')
            })
        }

        it('tells a transparent picture from an opaque one that looks the same on white', async function() {
            const white = (alpha: number) => sharp({create: {width: 300, height: 200, channels: 4,
                background: {r: 255, g: 255, b: 255, alpha}}})
            const [clear, opaque] = [await white(0).webp().toBuffer(), await white(1).avif().toBuffer()]
            assert.strictEqual(await samePicture(clear, opaque), false)
            assert.strictEqual(await samePicture(clear, await white(0).avif().toBuffer()), true)
            assert.strictEqual(await samePicture(await white(1).webp().toBuffer(), opaque), true)
        })

        it('does not wait for the encoder when the source has become an animation', async function() {
            this.timeout(20000)
            const {first, variant} = await webpOnly()
            respond = (res) => { res.writeHead(200); res.end(gif) }
            const release = await occupyEncoder()
            const probe = encoderProbe.freeNow
            encoderProbe.freeNow = () => true // free when checked, taken after the fetch
            const answer = get(variant, AVIF_ACCEPT)
            try {
                const res = await Promise.race([answer, new Promise((resolve) => setTimeout(() => resolve('queued'), 3000))])
                assert.notStrictEqual(res, 'queued', 'the upgrade waited for an encode slot')
                isStandIn(res, first)
            } finally {
                encoderProbe.freeNow = probe
                await release()
                await answer
            }
        })

        it('upgrades a detailed picture with transparency, which the two encoders render slightly differently', async function() {
            this.timeout(20000)
            const small = jpeg
            const noise = await sharp({create: {width: 700, height: 500, channels: 3, background: '#808080',
                noise: {type: 'gaussian', mean: 128, sigma: 60}} as any}).png().toBuffer()
            jpeg = await sharp(noise).ensureAlpha(0.4).png().toBuffer()
            try {
                const {variant} = await webpOnly()
                assert.strictEqual((await get(variant, AVIF_ACCEPT)).headers['content-type'], 'image/avif')
            } finally {
                jpeg = small
            }
        })

        it('tries a failed source again once its failure has expired', async function() {
            this.timeout(20000)
            const {first, variant} = await webpOnly()
            respond = (res) => { res.writeHead(404); res.end() }
            isStandIn(await get(variant, AVIF_ACCEPT), first)
            respond = undefined
            isStandIn(await get(variant, AVIF_ACCEPT), first)
            const now = Date.now
            Date.now = () => now() + UPGRADE_FAILED_TTL_MS + 1000
            try {
                assert.strictEqual((await get(variant, AVIF_ACCEPT)).headers['content-type'], 'image/avif')
            } finally {
                Date.now = now
            }
        })

        it('never fetches an upload of our own that its store does not have', async function() {
            this.timeout(20000)
            const key = 'D' + multihash.toB58String(multihash.encode(createHash('sha256').update('own-upload-96').digest(), 'sha2-256'))
            await storeWrite(uploadStore, key, jpeg)
            const variant = variantOf(`${config.get('service_url')}/${key}/photo.jpg`)
            const first = await get(variant, AVIF_ACCEPT)
            assert.strictEqual(first.headers['content-type'], 'image/webp')
            await storeRemove(uploadStore, key)
            const mod = require('./../src/fetch-image')
            const original = mod.fetchImageWithFallbacks
            let calls = 0
            mod.fetchImageWithFallbacks = (...args: any[]) => { calls++; return original(...args) }
            try {
                isStandIn(await get(variant, AVIF_ACCEPT), first)
            } finally {
                mod.fetchImageWithFallbacks = original
            }
            assert.strictEqual(calls, 0)
        })

        it('does not fetch a URL already known to be dead', async function() {
            this.timeout(20000)
            const {src, first, variant} = await webpOnly()
            await markDeadUrl(src)
            try {
                const before = fetches
                isStandIn(await get(variant, AVIF_ACCEPT), first)
                assert.strictEqual(fetches, before)
            } finally {
                await clearDeadUrl(src)
            }
            assert.strictEqual((await get(variant, AVIF_ACCEPT)).headers['content-type'], 'image/avif', 'upgrades once the entry is gone')
        })

        it('answers with the stored WebP within the upgrade fetch budget when the source hangs', async function() {
            this.timeout(30000)
            const {src, first, variant} = await webpOnly()
            respond = () => undefined // never answers
            const started = Date.now()
            isStandIn(await get(variant, AVIF_ACCEPT), first)
            assert.ok(Date.now() - started < AVIF_UPGRADE_FETCH_MS + 2000, 'bounded by its own budget')
            assert.strictEqual(await isKnownDeadUrl(src), false, 'not negative-cached')
        })

        describe('when Redis stalls', function() {
            const common = require('./../src/common')
            const originals = {redisGet: common.redisGet, redisDel: common.redisDel}
            const stall = (call: 'redisGet' | 'redisDel') => {
                common[call] = (key: string) => key.startsWith('negfetch:') ? new Promise(() => undefined) : originals[call](key)
            }
            afterEach(() => { Object.assign(common, originals) })

            it('answers with the stored WebP soon, without a fetch, when it cannot tell whether the URL is dead', async function() {
                this.timeout(20000)
                const {first, variant} = await webpOnly()
                stall('redisGet')
                const before = fetches
                const answer = await Promise.race([get(variant, AVIF_ACCEPT),
                    new Promise((resolve) => setTimeout(() => resolve('stalled'), 2500))])
                assert.notStrictEqual(answer, 'stalled')
                isStandIn(answer, first)
                assert.strictEqual(fetches, before)
                Object.assign(common, originals)
                // the slot is free again, and the stall is not held against the source
                assert.strictEqual((await get(variant, AVIF_ACCEPT)).headers['content-type'], 'image/avif')
            })

            it('still upgrades, holding nothing back, when the dead mark cannot be cleared', async function() {
                this.timeout(20000)
                const {variant} = await webpOnly()
                stall('redisDel')
                const answer: any = await Promise.race([get(variant, AVIF_ACCEPT),
                    new Promise((resolve) => setTimeout(() => resolve('stalled'), 2500))])
                assert.notStrictEqual(answer, 'stalled')
                assert.strictEqual(answer.headers['content-type'], 'image/avif')
            })
        })

        it('does not fetch while the encoder is busy', async function() {
            this.timeout(20000)
            const {first, variant} = await webpOnly()
            const release = await occupyEncoder()
            try {
                const before = fetches
                isStandIn(await get(variant, AVIF_ACCEPT), first)
                assert.strictEqual(fetches, before)
            } finally {
                await release()
            }
        })

        it('fetches once for repeat requests at the same time', async function() {
            this.timeout(20000)
            const {first, variant} = await webpOnly()
            const gate = deferred()
            respond = (res) => { void gate.promise.then(() => { res.writeHead(200); res.end(jpeg) }) }
            const before = fetches
            const upgrade = get(variant, AVIF_ACCEPT)
            try {
                for (let i = 0; i < 300 && fetches === before; i++) { await new Promise((r) => setTimeout(r, 10)) }
                assert.strictEqual(fetches, before + 1)
                isStandIn(await get(variant, AVIF_ACCEPT), first)
                assert.strictEqual(fetches, before + 1, 'no second fetch while one runs')
            } finally {
                gate.release()
            }
            assert.strictEqual((await upgrade).headers['content-type'], 'image/avif')
        })

        it('runs no more upgrade fetches at once than there are encode slots', async function() {
            this.timeout(20000)
            const {limit} = encodeLimitStats()
            const sources: Array<{first: any, variant: string}> = []
            for (let i = 0; i <= limit; i++) { sources.push(await webpOnly()) }
            const gate = deferred()
            respond = (res) => { void gate.promise.then(() => { res.writeHead(200); res.end(jpeg) }) }
            const before = fetches
            const running = sources.slice(0, limit).map((s) => get(s.variant, AVIF_ACCEPT))
            try {
                for (let i = 0; i < 300 && fetches < before + limit; i++) { await new Promise((r) => setTimeout(r, 10)) }
                assert.strictEqual(fetches, before + limit)
                isStandIn(await get(sources[limit].variant, AVIF_ACCEPT), sources[limit].first)
                assert.strictEqual(fetches, before + limit)
            } finally {
                gate.release()
                await Promise.all(running)
            }
        })

        it('gives its slot back after every upgrade that succeeds', async function() {
            this.timeout(30000)
            for (let i = 0; i <= encodeLimitStats().limit; i++) {
                const {variant} = await webpOnly()
                assert.strictEqual((await get(variant, AVIF_ACCEPT)).headers['content-type'], 'image/avif', `upgrade ${i + 1}`)
            }
        })

        it('an optional fetch that fails throws instead of loading the default image', async function() {
            this.timeout(20000)
            const src = newSource()
            const asked: string[] = []
            respond = (res) => { asked.push(String((res as any).req.url)); res.writeHead(404); res.end() }
            const log = {info() { /* quiet */ }, warn() { /* quiet */ }, error() { /* quiet */ }}
            await assert.rejects(fetchImageWithFallbacks(src, base58Enc(src), 'test', `http://localhost:${imagePort}/default.png`, log,
                {optional: true, deadlineAt: Date.now() + 3000}), /Optional fetch failed/)
            assert.ok(asked.length > 0)
            assert.ok(!asked.includes('/default.png'), 'the default image is not fetched')
        })

        it('upgrades later when only the encoder was taken during the fetch', async function() {
            this.timeout(20000)
            const {src, first, variant} = await webpOnly()
            const release = await occupyEncoder()
            const probe = encoderProbe.freeNow
            encoderProbe.freeNow = () => true // free when checked, taken after the fetch
            try {
                isStandIn(await get(variant, AVIF_ACCEPT), first)
            } finally {
                encoderProbe.freeNow = probe
                await release()
            }
            assert.strictEqual(await storeExists(proxyStore, origKeyOf(src)), false, 'the fetched original is not stored')
            assert.strictEqual((await get(variant, AVIF_ACCEPT)).headers['content-type'], 'image/avif')
        })
    })

    it('renders the AVIF from an archived original, which needs no upstream fetch', async function() {
        this.timeout(20000)
        const src = newSource()
        const variant = url(src, 'format=match&mode=fit&width=600')
        assert.strictEqual((await get(variant, AVIF_ACCEPT)).headers['content-type'], 'image/webp')
        await storeRemove(proxyStore, origKeyOf(src))
        await storeWrite(uploadStore, origKeyOf(src), jpeg) // a rescued dead-origin original
        const before = fetches
        const again = await get(variant, AVIF_ACCEPT)
        assert.strictEqual(again.headers['content-type'], 'image/avif')
        assert.match(String(again.headers['cache-control']), /immutable/)
        assert.strictEqual(fetches, before, 'no upstream fetch')
    })

    it('falls back to the stored WebP when the stored original is not an image', async function() {
        this.timeout(20000)
        const src = newSource()
        const variant = url(src, 'format=match&mode=fit&width=600')
        const first = await get(variant, AVIF_ACCEPT)
        await storeWrite(proxyStore, origKeyOf(src), Buffer.from('not an image at all'))
        const before = fetches
        const again = await get(variant, AVIF_ACCEPT)
        assert.strictEqual(again.statusCode, 200)
        assert.strictEqual(again.headers['content-type'], 'image/webp')
        assert.strictEqual(again.headers['cache-control'], AVIF_STAND_IN_CACHE_CONTROL)
        assert.strictEqual(again.headers['etag'], first.headers['etag'])
        assert.strictEqual(fetches, before, 'no upstream fetch')
    })

    it('falls back to the stored WebP when the stored original sniffs as JPEG but cannot be decoded', async function() {
        this.timeout(20000)
        const src = newSource()
        const variant = url(src, 'format=match&mode=fit&width=600')
        const first = await get(variant, AVIF_ACCEPT)
        await storeWrite(proxyStore, origKeyOf(src), Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40)]))
        const before = fetches
        // the metadata retry walks the public mirrors; the upgrade must never get there
        const utils = require('./../src/utils')
        const retry = utils.getSharpMetadataWithRetry
        let retries = 0
        utils.getSharpMetadataWithRetry = (...args: any[]) => { retries++; return retry(...args) }
        let again: any
        try {
            again = await get(variant, AVIF_ACCEPT)
        } finally {
            utils.getSharpMetadataWithRetry = retry
        }
        assert.strictEqual(retries, 0, 'no metadata retry')
        assert.strictEqual(again.statusCode, 200)
        assert.strictEqual(again.headers['content-type'], 'image/webp')
        assert.strictEqual(again.headers['etag'], first.headers['etag'])
        assert.strictEqual(fetches, before, 'no upstream fetch')
    })

    it('falls back to the stored WebP, unreported, when the AVIF encode fails', async function() {
        this.timeout(20000)
        const src = newSource()
        const variant = url(src, 'format=match&mode=fit&width=600')
        const first = await get(variant, AVIF_ACCEPT)
        // readable headers, pixel data the encoder cannot get through
        const corrupt = require('fs').readFileSync(require('path').resolve(__dirname, 'test-corrupt-pixels.webp'))
        await storeWrite(proxyStore, origKeyOf(src), corrupt)
        const sentry = require('./../src/sentry')
        const capture = sentry.captureImageFailure
        const reported: string[] = []
        sentry.captureImageFailure = (kind: string, ...rest: any[]) => { reported.push(kind); return capture(kind, ...rest) }
        let again: any
        try {
            again = await get(variant, AVIF_ACCEPT)
        } finally {
            sentry.captureImageFailure = capture
        }
        assert.strictEqual(again.statusCode, 200)
        assert.strictEqual(again.headers['content-type'], 'image/webp')
        assert.strictEqual(again.headers['etag'], first.headers['etag'])
        assert.deepStrictEqual(reported, [], 'a failed optional upgrade is not an image failure')
    })

    it('answers an animation with its stored WebP for good, without a second animated encode', async function() {
        this.timeout(30000)
        const variant = url(newSource('gif'), 'format=match&mode=fit&width=600')
        const first = await get(variant, AVIF_ACCEPT)
        assert.strictEqual(first.statusCode, 200)
        assert.strictEqual(first.headers['content-type'], 'image/webp')
        assert.ok(((await sharp(first.body, {animated: true}).metadata()).pages || 1) > 1, 'fixture renders animated')
        const again = await get(variant, AVIF_ACCEPT)
        assert.strictEqual(again.headers['content-type'], 'image/webp')
        assert.match(String(again.headers['cache-control']), /immutable/)
        assert.strictEqual(again.headers['etag'], first.headers['etag'], 'the stored render, not a new one')
    })

    it('tells a still WebP from an animated one or another format by its head', async function() {
        const still = await sharp({create: {width: 40, height: 30, channels: 3, background: '#888'}}).webp().toBuffer()
        const alpha = await sharp({create: {width: 40, height: 30, channels: 4, background: {r: 1, g: 2, b: 3, alpha: 0.5}}})
            .webp().toBuffer()
        const animated = await sharp(gif, {animated: true}).webp().toBuffer()
        assert.strictEqual(isStillWebp(still), true)
        assert.strictEqual(isStillWebp(alpha), true, 'VP8X without the animation flag')
        assert.strictEqual(isStillWebp(animated), false)
        assert.strictEqual(isStillWebp(gif), false)
        assert.strictEqual(isStillWebp(still.subarray(0, 10)), false, 'too short to tell')
    })

    it('clears the WebP sibling too when an AVIF client invalidates', async function() {
        this.timeout(20000)
        const variant = url(newSource(), 'format=match&mode=fit&width=600')
        const old = await get(variant, AVIF_ACCEPT) // stores the WebP
        const original = jpeg
        jpeg = await sharp({create: {width: 1600, height: 1000, channels: 3, background: {r: 20, g: 40, b: 220}}}).jpeg().toBuffer()
        try {
            const inv = await needle('get', variant + '&invalidate=1', null,
                {follow_max: 0, headers: {'accept': AVIF_ACCEPT, 'x-invalidate-key': 'test-invalidate-token'}})
            assert.strictEqual(inv.statusCode, 200)
            const webp = await get(variant, WEBP_ACCEPT)
            assert.strictEqual(webp.headers['content-type'], 'image/webp')
            assert.notStrictEqual(webp.headers['etag'], old.headers['etag'], 'the stale WebP is gone')
            const {dominant} = await sharp(webp.body).stats()
            assert.ok(dominant.b > dominant.r, 'rendered from the new original')
        } finally {
            jpeg = original
        }
    })

    it('never answers WebP to a client that takes AVIF but not WebP', async function() {
        this.timeout(30000)
        const avifOnly = 'image/avif,image/png,image/*;q=0.8'
        const still = await get(url(newSource(), 'format=match&mode=fit&width=600'), avifOnly)
        assert.strictEqual(still.headers['content-type'], 'image/avif')
        // a WebP client stored an animated WebP under the WebP key first
        const variant = url(newSource('gif'), 'format=match&mode=fit&width=600')
        assert.strictEqual((await get(variant, WEBP_ACCEPT)).headers['content-type'], 'image/webp')
        const anim = await get(variant, avifOnly)
        assert.notStrictEqual(anim.headers['content-type'], 'image/webp')
    })

    it('leaves clients without AVIF as they were', async function() {
        this.timeout(20000)
        const res = await get(url(newSource(), 'format=match&mode=fit&width=600'), WEBP_ACCEPT)
        assert.strictEqual(res.headers['content-type'], 'image/webp')
        assert.match(String(res.headers['cache-control']), /immutable/)
    })
})
