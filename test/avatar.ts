import 'mocha'
import assert from 'assert'
import * as http from 'http'
import etag from 'etag'
import needle from 'needle'
import sharp from 'sharp'

import * as fs from 'fs'
import * as path from 'path'

import {app} from './../src/app'
import {initBlacklistService} from './../src/blacklist-service'
import {proxyStore} from './../src/common'
import {getImageKey, getUrlHashKey, OutputFormat, ScalingMode, storeExists} from './../src/utils'
import {realEtag} from './../src/served-image'
import {BROKEN_AVATAR_URL, largeImage, mockProfiles, pointHealthyProfileAt, purgedDuring} from './index'

describe('avatar', function() {
    let port: number
    const server = http.createServer(app.callback())

    before((done) => {
        server.listen(0, 'localhost', () => {
            port = (server.address() as any).port
            done()
        })
    })
    after((done) => { server.close(done) })

    // A source that genuinely loads, for the tests that need a real image rather
    // than a placeholder: every fixture URL in mockProfiles points nowhere
    let large: Buffer
    before(async () => { large = await largeImage() })
    const imageServer = http.createServer((req, res) => {
        if (String(req.url).startsWith('/large.png')) {
            res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Encoding': 'gzip' })
            res.end(large)
            return
        }
        fs.createReadStream(path.resolve(__dirname, 'test.jpg')).pipe(res)
    })
    before((done) => {
        imageServer.listen(0, 'localhost', () => {
            pointHealthyProfileAt(`http://localhost:${ (imageServer.address() as any).port }`)
            done()
        })
    })
    after((done) => { imageServer.close(done) })

    it('should serve avatar for known user', async function() {
        this.slow(2000)
        this.timeout(10000)
        const res = await needle('get', `http://localhost:${port}/u/foo/avatar`)
        assert.equal(res.statusCode, 200)
        assert(res.body.length > 0, 'body should not be empty')
        const meta = await sharp(res.body).metadata()
        assert(meta.width && meta.width <= 256, 'avatar width should be <= 256')
        assert(meta.height && meta.height <= 256, 'avatar height should be <= 256')
    })

    it('reaches the fetch when the first variant lookup stalls', async function() {
        this.slow(3000)
        this.timeout(10000)
        const realExists = proxyStore.exists
        const pending: any[] = []
        ;(proxyStore as any).exists = (_key: any, done: any) => { pending.push(done) }
        const t0 = Date.now()
        try {
            const res = await needle('get', `http://localhost:${port}/u/healthy/avatar/64`)
            assert.equal(res.statusCode, 200)
            assert.equal((await sharp(res.body).metadata()).width, 64)
            assert(Date.now() - t0 < 2000, 'stalled lookups must cost at most a store budget each')
        } finally {
            ;(proxyStore as any).exists = realExists
            for (const done of pending) { try { done(null, false) } catch (_e) { /* settled */ } }
        }
    })

    it('should serve avatar with size parameter', async function() {
        this.slow(2000)
        this.timeout(10000)
        const res = await needle('get', `http://localhost:${port}/u/foo/avatar/64`)
        assert.equal(res.statusCode, 200)
        const meta = await sharp(res.body).metadata()
        assert.equal(meta.width, 64)
        assert.equal(meta.height, 64)
    })

    it('should not persist fallback bytes under the user key', async function() {
        this.slow(5000)
        this.timeout(30000)
        const res = await needle('get', `http://localhost:${port}/u/brokenimages/avatar`)
        assert.equal(res.statusCode, 200)
        // 120s freshness is how Varnish and CF identify a fallback render; it must
        // stay on the fallback response even though nothing is written to the store.
        assert.equal(res.headers['cache-control'], 'public,max-age=120')

        const origKey = getUrlHashKey(BROKEN_AVATAR_URL)
        const imageKey = getImageKey(origKey, {
            width: 256, height: 256, mode: ScalingMode.Cover, format: OutputFormat.Match,
        } as any)
        assert((await storeExists(proxyStore, origKey)) === false,
            'default avatar bytes were stored as the user original')
        assert((await storeExists(proxyStore, imageKey)) === false,
            'default avatar bytes were stored as the user variant')
    })

    it('redirects a mixed-case name to the lowercase URL, keeping size and query', async function() {
        const res = await needle('get', `http://localhost:${port}/u/Foo/avatar/small?x=1`, { follow_max: 0 })
        assert.equal(res.statusCode, 301)
        assert.equal(res.headers['location'], '/u/foo/avatar/small?x=1')
    })

    it('drops the CDN cache-key tag from a canonicalising redirect', async function() {
        const res = await needle('get', `http://localhost:${port}/u/Foo/avatar/small?x=1&_acc=avif`, { follow_max: 0 })
        assert.equal(res.statusCode, 301)
        assert.equal(res.headers['location'], '/u/foo/avatar/small?x=1')
    })

    it('answers no-store when the cache-key tag disagrees with the Accept group', async function() {
        this.slow(3000)
        this.timeout(10000)
        const url = `http://localhost:${port}/u/healthy/avatar/small`
        const good = await needle('get', `${url}?_acc=0`, null, {headers: {accept: 'image/jpeg,image/png'}})
        assert.equal(good.statusCode, 200)
        assert.notEqual(good.headers['cache-control'], 'no-store', 'a matching tag keeps the normal policy')
        const bad = await needle('get', `${url}?_acc=0`, null, {headers: {accept: 'image/avif,image/webp,*/*'}})
        assert.equal(bad.statusCode, 200)
        // no-cache: the VCL keeps an avatar unless it says no-cache, and rewrites the
        // header to a cacheable one, so a bare no-store would be cached at Varnish and the CDN
        assert.equal(bad.headers['cache-control'], 'no-cache, no-store')
    })

    it('still rejects an invalid mixed-case name instead of redirecting it', async function() {
        const res = await needle('get', `http://localhost:${port}/u/Fo!o/avatar`, { follow_max: 0 })
        assert.equal(res.statusCode, 404)
    })

    it('serves every size and query variant with the normal policy (the CDN purge is by prefix)', async function() {
        this.slow(3000)
        this.timeout(10000)
        for (const suffix of ['', '/', '/medium', '/64', '/small/', '?x=1']) {
            const res = await needle('get', `http://localhost:${port}/u/healthy/avatar${suffix}`)
            assert.equal(res.statusCode, 200, `suffix ${suffix || '(none)'}`)
            assert.equal(res.headers['cache-control'], 'public,max-age=3600', `suffix ${suffix || '(none)'}`)
        }
    })
    it('redirects a percent-encoded name to the plain lowercase URL', async function() {
        const res = await needle('get', `http://localhost:${port}/u/%41lice/avatar/small?x=1`, { follow_max: 0 })
        assert.equal(res.statusCode, 301)
        assert.equal(res.headers['location'], '/u/alice/avatar/small?x=1')
    })

    it('redirects an encoded name even when it decodes to lowercase', async function() {
        const res = await needle('get', `http://localhost:${port}/u/%61lice/avatar`, { follow_max: 0 })
        assert.equal(res.statusCode, 301)
        assert.equal(res.headers['location'], '/u/alice/avatar')
    })

    it('redirects a mixed-case avatar segment to the lowercase path', async function() {
        for (const [from, to] of [['/U/foo/avatar', '/u/foo/avatar'], ['/u/foo/Avatar', '/u/foo/avatar'], ['/u/foo/AVATAR/x?y=1', '/u/foo/avatar/x?y=1']]) {
            const res = await needle('get', `http://localhost:${port}${from}`, { follow_max: 0 })
            assert.equal(res.statusCode, 301, from)
            assert.equal(res.headers['location'], to)
        }
    })

    it('should reject short usernames', async function() {
        const res = await needle('get', `http://localhost:${port}/u/ab/avatar`)
        assert.equal(res.statusCode, 404)
    })

    it('should reject invalid usernames', async function() {
        const res = await needle('get', `http://localhost:${port}/u/INVALID_USER!/avatar`)
        assert.equal(res.statusCode, 404)
    })

    it('should reject POST method', async function() {
        const res = await needle('post', `http://localhost:${port}/u/foo/avatar`, {})
        // POST to a GET-only route hits the 404 catch-all
        assert(res.statusCode === 404 || res.statusCode === 405)
    })

    it('should set cache headers', async function() {
        this.slow(2000)
        this.timeout(10000)
        const res = await needle('get', `http://localhost:${port}/u/foo/avatar`)
        assert.equal(res.statusCode, 200)
        assert(res.headers['cache-control'], 'should have cache-control header')
        assert(res.headers['etag'], 'should have etag header')
        assert(res.headers['vary'], 'should have vary header')
        assert(res.headers['content-type'], 'should have content-type header')
    })

    it('should negotiate WebP via Accept header', async function() {
        this.slow(2000)
        this.timeout(10000)
        const res = await needle('get', `http://localhost:${port}/u/foo/avatar`, {
            headers: { 'Accept': 'image/webp,image/png,*/*' }
        })
        assert.equal(res.statusCode, 200)
        const meta = await sharp(res.body).metadata()
        assert.equal(meta.format, 'webp')
    })

    it('should redirect /webp/ avatar to non-webp URL', async function() {
        const res = await needle('get', `http://localhost:${port}/webp/u/foo/avatar/small`, {
            follow_max: 0
        })
        assert.equal(res.statusCode, 302)
        assert(res.headers['location'].includes('/u/foo/avatar/small'))
        assert(!res.headers['location'].includes('/webp/'))
    })

    it('should serve cached avatar on second request', async function() {
        this.slow(2000)
        this.timeout(10000)
        // First request populates cache
        await needle('get', `http://localhost:${port}/u/foo/avatar/64`)
        // Second request should serve from cache
        const res = await needle('get', `http://localhost:${port}/u/foo/avatar/64`)
        assert.equal(res.statusCode, 200)
        const meta = await sharp(res.body).metadata()
        assert.equal(meta.width, 64)
    })

    it('should return ETag for caching', async function() {
        this.slow(2000)
        this.timeout(10000)
        const first = await needle('get', `http://localhost:${port}/u/foo/avatar`)
        assert.equal(first.statusCode, 200)
        assert(first.headers['etag'], 'response should have etag')
        assert.equal(first.headers['last-modified'], undefined,
            'no Last-Modified: it carried the profile timestamp, which says nothing about the stored bytes')
    })

    it('answers 304 for conditional revalidation of a healthy avatar', async function() {
        this.slow(3000)
        this.timeout(15000)
        const warm = await needle('get', `http://localhost:${port}/u/healthy/avatar`)
        assert.equal(warm.statusCode, 200)
        assert.equal(warm.headers['cache-control'], 'public,max-age=3600', 'a real avatar carries the real freshness')
        const inm = await needle('get', `http://localhost:${port}/u/healthy/avatar`,
            null, { headers: { 'if-none-match': warm.headers.etag as string } })
        assert.equal(inm.statusCode, 304)
        // an If-Modified-Since-only revalidation is not honoured: the content
        // validator is the only thing that can vouch for the stored bytes
        const ims = await needle('get', `http://localhost:${port}/u/healthy/avatar`,
            null, { headers: { 'if-modified-since': new Date().toUTCString() } })
        assert.equal(ims.statusCode, 200)
    })

    it('gives a placeholder its own ETag, so it never revalidates as the real avatar', async function() {
        this.slow(5000)
        this.timeout(30000)
        // foo's avatar points at a host that does not exist: the response is the
        // default standing in for it, and used to carry the real image's ETag
        const warm = await needle('get', `http://localhost:${port}/u/foo/avatar`)
        assert.equal(warm.statusCode, 200)
        assert.equal(warm.headers['cache-control'], 'public,max-age=120')
        const realUrl = mockProfiles.foo.metadata.profile.profile_image
        const keys = [OutputFormat.Match, OutputFormat.WEBP, OutputFormat.AVIF].map((format) =>
            getImageKey(getUrlHashKey(realUrl), { width: 256, height: 256, mode: ScalingMode.Cover, format } as any))
        const realEtags = keys.flatMap((k) => [etag(k), realEtag(k, warm.body, warm.body.length)])
        assert(!realEtags.includes(warm.headers.etag as string),
            'placeholder must not wear the ETag the real avatar would have')
        // and a client presenting the placeholder ETag is not told it is current
        const inm = await needle('get', `http://localhost:${port}/u/foo/avatar`,
            null, { headers: { 'if-none-match': warm.headers.etag as string } })
        assert.equal(inm.statusCode, 200)
        assert.equal(inm.headers.etag, warm.headers.etag, 'placeholder ETag is deterministic')
    })

    it('stops serving cached variants once the source domain is blacklisted', async function() {
        this.slow(5000)
        this.timeout(30000)
        let srcPort = 0
        let srcHits = 0
        const srcServer = http.createServer((req, res) => {
            srcHits++
            fs.createReadStream(path.resolve(__dirname, 'test.jpg')).pipe(res)
        })
        await new Promise<void>((resolve) => {
            srcServer.listen(0, '127.0.0.1', () => { srcPort = (srcServer.address() as any).port; resolve() })
        })
        mockProfiles.blockyavatar = {
            name: 'blockyavatar', active: '2024-01-01T00:00:00', created: '2016-01-01T00:00:00',
            id: 990, post_count: 1, reputation: 25, blacklists: [],
            stats: { followers: 0, following: 0, rank: 0 },
            metadata: { profile: { name: 'Blocky', profile_image: `http://127.0.0.1:${srcPort}/blocky.jpg` } },
        }
        try {
            // populate the original and rendered-variant caches
            const warm = await needle('get', `http://localhost:${port}/u/blockyavatar/avatar`)
            assert.equal(warm.statusCode, 200)
            assert.equal(warm.headers['cache-control'], 'public,max-age=3600')
            assert(srcHits > 0, 'warm request must have fetched the source')
            const warmEtag = warm.headers.etag as string

            initBlacklistService([], [], ['127.0.0.1'])
            try {
                const hitsBefore = srcHits
                // conditional request against the cached ETag must not shortcut to 304
                const res = await needle('get', `http://localhost:${port}/u/blockyavatar/avatar`,
                    null, { headers: { 'if-none-match': warmEtag } })
                assert.equal(res.statusCode, 200, 'must not answer 304 for the blocked source ETag')
                assert.equal(res.headers['cache-control'], 'public,max-age=120')
                assert(Buffer.isBuffer(res.body) && !warm.body.equals(res.body),
                    'cached source bytes must not be served')
                assert.equal(srcHits, hitsBefore, 'blocked source must not be re-fetched')

                // a date-only revalidation must not shortcut either
                const ims = await needle('get', `http://localhost:${port}/u/blockyavatar/avatar`,
                    null, { headers: { 'if-modified-since': new Date().toUTCString() } })
                assert.equal(ims.statusCode, 200, 'must not answer 304 for If-Modified-Since revalidation')
                assert.equal(ims.headers['cache-control'], 'public,max-age=120')
            } finally {
                initBlacklistService([], [], [])
            }
        } finally {
            delete mockProfiles.blockyavatar
            await new Promise<void>((resolve) => { srcServer.close(() => resolve()) })
        }
    })

    describe('the CDN purge after a fetch', function() {
        this.slow(5000)
        this.timeout(30000)
        let tries = 0
        /** What a first request purges when the avatar of the account is at that URL. */
        const purgedFor = (source: string) => {
            const name = `fetched${ ++tries }`
            const base = `http://localhost:${ (imageServer.address() as any).port }`
            mockProfiles[name] = {
                ...mockProfiles.healthy,
                name,
                metadata: { profile: { profile_image: source.replace('{base}', base) } },
            }
            return purgedDuring(async () => {
                const res = await needle('get', `http://localhost:${port}/u/${name}/avatar`)
                assert.equal(res.statusCode, 200)
            })
        }
        /** The sizes of the avatar that are purged, and nothing else is. */
        const sizesOf = (purged: string[]) => Array.from(new Set(purged.map((url) => {
            const [path, size] = new URL(url).pathname.split(`/u/fetched${ tries }/avatar/`)
            assert.equal(path, '', url)
            return size
        }))).sort()
        const allSizes = ['', 'large', 'medium', 'small']

        it('is asked for once the image is stored', async function() {
            const purged = await purgedFor('{base}/small.jpg')
            assert.deepEqual(sizesOf(purged), allSizes)
        })

        it('is asked for also when the image is too large to be stored', async function() {
            const purged = await purgedFor('{base}/large.png')
            const origKey = getUrlHashKey(mockProfiles[`fetched${ tries }`].metadata.profile.profile_image)
            assert.equal(await storeExists(proxyStore, origKey), false)
            assert.deepEqual(sizesOf(purged), allSizes)
        })

        it('is not asked for when storing failed: each request fetches again then', async function() {
            const real = proxyStore.createWriteStream
            ;(proxyStore as any).createWriteStream = () => { throw new Error('store is down') }
            try {
                assert.deepEqual(await purgedFor('{base}/unstored.jpg'), [])
            } finally {
                ;(proxyStore as any).createWriteStream = real
            }
        })

        it('is not asked for when the render of a too large image is not stored either', async function() {
            const real = proxyStore.createWriteStream
            ;(proxyStore as any).createWriteStream = () => { throw new Error('store is down') }
            try {
                assert.deepEqual(await purgedFor('{base}/large.png?unstored'), [])
            } finally {
                ;(proxyStore as any).createWriteStream = real
            }
        })

        it('is not asked for a placeholder', async function() {
            assert.deepEqual(await purgedFor('http://no-such-host.invalid/avatar.jpg'), [])
        })
    })
})
