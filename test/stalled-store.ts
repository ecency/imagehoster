import 'mocha'
import assert from 'assert'
import {createHash} from 'crypto'
import * as http from 'http'
import * as multihash from 'multihashes'
import needle from 'needle'
import sharp from 'sharp'
import {PassThrough} from 'stream'

import {app} from './../src/app'
import * as common from './../src/common'
import {DEFAULT_FALLBACK_IMAGE_URL, SERVICE_BASE_URL, STORE_LOOKUP_WAIT_MS, STORE_OP_TIMEOUT_MS} from './../src/constants'
import * as utils from './../src/utils'
import {base58Enc, getUrlHashKey, readStream, storeExists, storeRemove, storeWrite} from './../src/utils'
import {mockProfiles, purgedDuring} from './index'

/**
 * A store that holds an original but is slow to say so (#99). In the test config a
 * store call on the way to a fetch gets 300ms and the longest read 900ms.
 */
describe('stalled object store', function() {
    this.timeout(10000)
    this.slow(3000)

    let port: number
    const server = http.createServer(app.callback())
    before((done) => { server.listen(0, 'localhost', () => { port = (server.address() as any).port; done() }) })
    after((done) => { server.close(done) })

    const picture = (width: number, height: number, background: string) =>
        sharp({create: {width, height, channels: 3, background}}).png().toBuffer()
    const widthOf = async (body: Buffer) => (await sharp(body).metadata()).width
    // told apart by their width, which no test asks to change
    let stored: Buffer // 40 wide
    let mirrored: Buffer // 50 wide
    let standIn: Buffer // 60 wide
    before(async () => {
        stored = await picture(40, 20, '#336699')
        mirrored = await picture(50, 25, '#993366')
        standIn = await picture(60, 60, '#cccccc')
    })

    // Nothing here leaves the machine: every outgoing fetch lands in this stub, which
    // knows the default images and whatever `sources` a test adds, and says 404 to the rest
    type Source = (signal?: AbortSignal) => Promise<any>
    const ok = (body: Buffer) => ({statusCode: 200, headers: {}, body})
    const hang: Source = (signal) => new Promise((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(new Error('cut')), {once: true})
    })
    let sources: {[url: string]: Source}
    let asked: {url: string, signal?: AbortSignal}[]
    let onAsk: (() => void) | undefined
    const patched: any = utils
    const realFetch = patched.fetchUrl
    const patchedCommon: any = common
    const realRetention = patchedCommon.retentionStore
    beforeEach(() => {
        sources = {}
        asked = []
        onAsk = undefined
        patched.fetchUrl = async (url: string, opts: any) => {
            if (url.includes('default_avatar') || url.includes('cover_fallback') || url === DEFAULT_FALLBACK_IMAGE_URL) {
                return ok(standIn)
            }
            asked.push({url, signal: opts.signal})
            if (onAsk) { onAsk() }
            return sources[url] ? sources[url](opts.signal) : {statusCode: 404, headers: {}, body: Buffer.alloc(0)}
        }
        const archive = require('abstract-blob-store')()
        patchedCommon.retentionStore = archive
    })
    afterEach(() => {
        patched.fetchUrl = realFetch
        patchedCommon.retentionStore = realRetention
        for (const undo of undos.splice(0)) { undo() }
    })

    const undos: (() => void)[] = []
    const NEVER = Infinity
    /** Makes a store answer after a while, or NEVER. `state` tells what became of the calls. */
    const slow = (store: any, delays: {exists?: number, read?: number}, holds?: {key: string, bytes: Buffer}) => {
        const state = {since: [] as number[], signals: [] as AbortSignal[], reads: [] as PassThrough[], ended: [] as number[]}
        const {exists, createReadStream} = store
        undos.push(() => { store.exists = exists; store.createReadStream = createReadStream })
        const after = (ms: number | undefined, fn: () => void) => { if (ms !== NEVER) { setTimeout(fn, ms || 0) } }
        store.exists = (opts: any, cb: any) => {
            state.since.push(Date.now())
            state.signals.push(opts.signal)
            const key = typeof opts === 'string' ? opts : opts.key
            after(delays.exists, () => cb(null, !!holds && holds.key === key, holds && holds.bytes.length))
        }
        store.createReadStream = () => {
            const out = new PassThrough()
            state.reads.push(out)
            out.once('close', () => state.ended.push(Date.now()))
            after(delays.read, () => { if (!out.destroyed) { out.end(holds!.bytes) } })
            return out
        }
        return state
    }

    let n = 0
    const upload = () => {
        const key = 'DQmStalled' + Date.now() + 'x' + n++
        const url = `${ SERVICE_BASE_URL }/${ key }/photo.png`
        return {key, url, request: `http://localhost:${ port }/p/${ base58Enc(url) }`}
    }
    const keyOf = (url: string) => 'U' + multihash.toB58String(multihash.encode(createHash('sha1').update(url).digest(), 'sha1'))
    const external = () => {
        const url = `https://stalled.example.com/${ Date.now() }-${ n++ }.png`
        return {url, key: keyOf(url), request: `http://localhost:${ port }/p/${ base58Enc(url) }`}
    }
    const IMMUTABLE = 'public,max-age=31536000,immutable'
    const TEMPORARY = 'public,max-age=3600'

    it('serves an upload whose read answers after the store budget when nobody else has it', async function() {
        const {key, request} = upload()
        slow(common.uploadStore, {read: STORE_OP_TIMEOUT_MS + 250}, {key, bytes: stored})
        const res = await needle('get', request)
        assert.equal(res.statusCode, 200)
        assert.equal(await widthOf(res.body), 40, 'the stored image, not the default one')
        assert.equal(res.headers['cache-control'], IMMUTABLE)
        assert(asked.length > 0, 'the other sources were asked meanwhile')
    })

    it('serves another source that answers first, and lets go of the store read', async function() {
        const {key, url, request} = upload()
        const state = slow(common.uploadStore, {read: NEVER}, {key, bytes: stored})
        sources[url] = async () => ok(mirrored)
        const res = await needle('get', request)
        assert.equal(await widthOf(res.body), 50)
        assert.equal(res.headers['cache-control'], TEMPORARY, 'the store may still have the last word')
        assert.equal(state.reads.length, 1, 'one read, not one per attempt')
        assert.equal(state.reads[0].destroyed, true, 'the stalled read must be released')
    })

    it('asks no further source once the store has answered', async function() {
        const {url, key, request} = external()
        slow(patchedCommon.retentionStore, {read: STORE_OP_TIMEOUT_MS + 200}, {key, bytes: stored})
        sources[url] = hang
        const res = await needle('get', request)
        assert.equal(await widthOf(res.body), 40)
        await new Promise((resolve) => setTimeout(resolve, 50))
        assert.deepEqual(asked.map((a) => a.url), [url])
        assert.equal(asked[0].signal!.aborted, true, 'the fetch in flight must be cut')
    })

    it('does not hold a live upstream back for the whole budget of a stalled lookup', async function() {
        const {url, request} = external()
        const state = slow(common.uploadStore, {exists: NEVER})
        sources[url] = async () => ok(mirrored)
        let waited: number | undefined
        onAsk = () => { if (waited === undefined) { waited = Date.now() - state.since[0] } }
        const res = await needle('get', request)
        assert.equal(await widthOf(res.body), 50)
        assert(waited! < STORE_OP_TIMEOUT_MS * 2 / 3, `the upstream was asked ${ waited }ms into the stalled lookup`)
    })

    it('serves the archived original when its lookup answers late and the upstream is gone', async function() {
        const {key, request} = external()
        slow(patchedCommon.retentionStore, {exists: STORE_OP_TIMEOUT_MS - 80}, {key, bytes: stored})
        const res = await needle('get', request)
        assert.equal(await widthOf(res.body), 40, 'the archived image, not the default one')
        assert.equal(res.headers['cache-control'], IMMUTABLE)
    })

    it('keeps nothing of another source that wins while the archive may hold the original', async function() {
        const {url, key, request} = external()
        slow(patchedCommon.retentionStore, {exists: STORE_OP_TIMEOUT_MS - 80}, {key, bytes: stored})
        // the picture an image host puts in the place of one it removed
        sources[url] = async () => ok(mirrored)
        const res = await needle('get', request)
        assert.equal(await widthOf(res.body), 50)
        assert.equal(res.headers['cache-control'], TEMPORARY)
        for (const undo of undos.splice(0)) { undo() }
        await storeWrite(patchedCommon.retentionStore, key, stored)
        for (const query of ['', '?width=30&mode=fit']) {
            const later = await needle('get', request + query)
            assert.equal((await sharp(later.body).stats()).channels[0].mean < 100, true, 'the archived picture, once the archive answers')
            assert.equal(later.headers['cache-control'], IMMUTABLE)
        }
    })

    it('stops the lookup, and asks no further store, once another source has won', async function() {
        const {url, request} = external()
        const uploads = slow(common.uploadStore, {exists: NEVER})
        const archive = slow(patchedCommon.retentionStore, {exists: 0})
        sources[url] = async () => ok(mirrored)
        const t0 = Date.now()
        assert.equal(await widthOf((await needle('get', request)).body), 50)
        assert.equal(uploads.signals[0].aborted, true)
        assert(Date.now() - t0 < STORE_OP_TIMEOUT_MS, 'stopped, not timed out')
        await new Promise((resolve) => setTimeout(resolve, STORE_OP_TIMEOUT_MS))
        assert.equal(archive.since.length, 0)
    })

    for (const [what, fail] of [
        ['lookup', (store: any) => { store.exists = (_opts: any, cb: any) => cb(new Error('connection refused')) }],
        ['read', (store: any) => {
            store.createReadStream = () => {
                const out = new PassThrough()
                setImmediate(() => out.destroy(new Error('connection reset')))
                return out
            }
        }],
    ] as const) {
        it(`keeps nothing of another source when the ${ what } of the archive fails at once`, async function() {
            const {url, key, request} = external()
            slow(patchedCommon.retentionStore, {}, {key, bytes: stored})
            fail(patchedCommon.retentionStore)
            sources[url] = async () => ok(mirrored)
            const res = await needle('get', request)
            assert.equal(await widthOf(res.body), 50)
            assert.equal(res.headers['cache-control'], TEMPORARY)
            assert.equal(await storeExists(common.proxyStore, key), false)
        })
    }

    it('never writes over an upload that could not be read with what another source answers', async function() {
        const {key, url} = upload()
        await storeWrite(common.uploadStore, key, stored)
        mockProfiles.stalledupload = {...mockProfiles.foo, name: 'stalledupload', metadata: {profile: {profile_image: url}}}
        undos.push(() => { delete mockProfiles.stalledupload })
        slow(common.uploadStore, {}, {key, bytes: stored})
        ;(common.uploadStore as any).createReadStream = () => {
            const out = new PassThrough()
            setImmediate(() => out.destroy(new Error('connection reset')))
            return out
        }
        sources[url] = async () => ok(mirrored)
        const res = await needle('get', `http://localhost:${ port }/u/stalledupload/avatar/64`)
        assert.equal(res.statusCode, 200)
        for (const undo of undos.splice(0)) { undo() }
        assert.equal((await readStream(common.uploadStore.createReadStream(key) as any)).equals(stored), true)
    })

    it('keeps another source that wins once every store has said that it has nothing', async function() {
        const {url, key, request} = external()
        slow(patchedCommon.retentionStore, {exists: STORE_OP_TIMEOUT_MS - 130})
        sources[url] = () => new Promise((resolve) => setTimeout(() => resolve(ok(mirrored)), 200))
        const res = await needle('get', request)
        assert.equal(await widthOf(res.body), 50)
        assert.equal(res.headers['cache-control'], IMMUTABLE)
        assert.equal(await storeExists(common.proxyStore, key), true)
    })

    it('remembers a dead URL when the stores were slow to say that they do not have it', async function() {
        const {url, request} = external()
        slow(patchedCommon.retentionStore, {exists: STORE_OP_TIMEOUT_MS - 130})
        assert.equal(await widthOf((await needle('get', request)).body), 60)
        sources[url] = async () => ok(mirrored)
        assert.equal(await widthOf((await needle('get', request)).body), 60, 'skipped as recently dead')
    })

    it('does not remember a URL as dead when the read of its stored original failed', async function() {
        const {url, key, request} = external()
        slow(patchedCommon.retentionStore, {read: NEVER}, {key, bytes: stored})
        patchedCommon.retentionStore.createReadStream = () => {
            const out = new PassThrough()
            setImmediate(() => out.destroy(new Error('connection reset')))
            return out
        }
        assert.equal(await widthOf((await needle('get', request)).body), 60)
        sources[url] = async () => ok(mirrored)
        assert.equal(await widthOf((await needle('get', request)).body), 50, 'asked again')
    })

    it('keeps waiting for the store when another source answers with something else than an image', async function() {
        const {url, key, request} = external()
        slow(patchedCommon.retentionStore, {read: STORE_OP_TIMEOUT_MS + 250}, {key, bytes: stored})
        // what a dead image host often turns into
        sources[url] = async () => ok(Buffer.from('<!DOCTYPE html><html><body>This domain is for sale</body></html>'))
        const res = await needle('get', request)
        assert.equal(await widthOf(res.body), 40, 'the archived image, not the default one')
        assert.equal(res.headers['cache-control'], IMMUTABLE)
    })

    it('answers with the default image when nobody delivers, and remembers nothing as dead', async function() {
        const {url, key, request} = external()
        slow(patchedCommon.retentionStore, {read: NEVER}, {key, bytes: stored})
        const t0 = Date.now()
        const res = await needle('get', request)
        assert.equal(await widthOf(res.body), 60, 'the default image')
        assert.notEqual(res.headers['cache-control'], IMMUTABLE)
        assert(Date.now() - t0 < 3000, 'inside the request budget')
        sources[url] = async () => ok(mirrored)
        const again = await needle('get', request)
        assert.equal(await widthOf(again.body), 50, 'an image we hold is not a dead URL: the next request asks again')
    })

    it('still remembers a dead URL when the stores answered that they do not have it', async function() {
        const {url, request} = external()
        assert.equal(await widthOf((await needle('get', request)).body), 60)
        sources[url] = async () => ok(mirrored)
        assert.equal(await widthOf((await needle('get', request)).body), 60, 'skipped as recently dead')
    })

    for (const [where, store, kept] of [
        ['cached', () => common.proxyStore, false], ['archived', () => patchedCommon.retentionStore, true],
    ] as const) {
        it(`fetches again when the ${ where } original is not an image, and ${ kept ? 'keeps' : 'drops' } the stored one`, async function() {
            const {url, key, request} = external()
            const page = Buffer.from('<!DOCTYPE html><html><body>Not found</body></html>')
            await storeWrite(store(), key, page)
            sources[url] = async () => ok(mirrored)
            const res = await needle('get', request)
            assert.equal(await widthOf(res.body), 50)
            assert.equal(await storeExists(store(), key), kept)
        })
    }

    for (const [what, delays] of [['lookup', {exists: NEVER}], ['read', {read: NEVER}]] as const) {
        it(`answers an AVIF upgrade with the stored WebP when the ${ what } of the original stalls`, async function() {
            const {key, request} = upload()
            const large = await sharp({create: {width: 900, height: 700, channels: 3, background: '#2266aa'}}).png().toBuffer()
            await storeWrite(common.uploadStore, key, large)
            const ask = () => needle('get', `${ request }?width=800&mode=fit&format=match`, null, {headers: {accept: 'image/avif,image/webp,*/*'}})
            assert.equal((await ask()).headers['content-type'], 'image/webp', 'WebP first')
            const state = slow(common.uploadStore, delays, {key, bytes: large})
            const t0 = Date.now()
            const res = await ask()
            assert(Date.now() - t0 < STORE_OP_TIMEOUT_MS, 'after the short wait, not the whole store budget')
            assert.equal(res.headers['content-type'], 'image/webp')
            assert.equal(res.headers['cache-control'], 'public,max-age=600')
            assert.equal(asked.length, 0, 'an upgrade of an upload asks nobody else')
            for (const read of state.reads) { assert.equal(read.destroyed, true) }
            for (const undo of undos.splice(0)) { undo() }
            assert.equal((await ask()).headers['content-type'], 'image/avif', 'the upgrade works once the store does')
        })
    }

    it('gives an AVIF upgrade one short wait for the lookup and the read together', async function() {
        const {key, request} = upload()
        const large = await sharp({create: {width: 900, height: 700, channels: 3, background: '#2266aa'}}).png().toBuffer()
        await storeWrite(common.uploadStore, key, large)
        const ask = () => needle('get', `${ request }?width=800&mode=fit&format=match`, null, {headers: {accept: 'image/avif,image/webp,*/*'}})
        assert.equal((await ask()).headers['content-type'], 'image/webp', 'WebP first')
        const state = slow(common.uploadStore, {exists: 60, read: NEVER}, {key, bytes: large})
        assert.equal((await ask()).headers['content-type'], 'image/webp')
        assert.equal(state.since.length, 1, 'the store is not asked twice whether it holds the original')
        assert.equal(state.reads.length, 1)
        assert(state.ended[0] - state.since[0] < STORE_LOOKUP_WAIT_MS + 50, `gave up ${ state.ended[0] - state.since[0] }ms after the first question`)
    })

    it('waits for the store when another source answers /p/ with a format that route does not take', async function() {
        const {url, key, request} = external()
        slow(patchedCommon.retentionStore, {read: STORE_OP_TIMEOUT_MS + 250}, {key, bytes: stored})
        const tiff = await sharp({create: {width: 64, height: 64, channels: 3, background: '#ff0000'}}).tiff().toBuffer()
        sources[url] = async () => ok(tiff)
        assert.equal(await widthOf((await needle('get', request)).body), 40, 'the archived image, not the default one')
    })

    it('keeps waiting for the store when another source answers with a picture that cannot be read', async function() {
        const {url, key, request} = external()
        slow(patchedCommon.retentionStore, {read: STORE_OP_TIMEOUT_MS + 250}, {key, bytes: stored})
        sources[url] = async () => ok(mirrored.subarray(0, 30)) // still says PNG
        const res = await needle('get', request)
        assert.equal(await widthOf(res.body), 40, 'the archived image')
        assert.equal(res.headers['cache-control'], IMMUTABLE)
    })

    it('serves an avatar from the archive, not in a format few clients can show, when its upstream sends that first', async function() {
        const url = `https://stalled.example.com/tiff-late-${ Date.now() }`
        mockProfiles.stalledtifflate = {...mockProfiles.foo, name: 'stalledtifflate', metadata: {profile: {profile_image: url}}}
        undos.push(() => { delete mockProfiles.stalledtifflate })
        const tiff = await sharp({create: {width: 64, height: 64, channels: 3, background: '#ff0000'}}).tiff().toBuffer()
        slow(patchedCommon.retentionStore, {read: STORE_OP_TIMEOUT_MS + 250}, {key: getUrlHashKey(url), bytes: await picture(64, 64, '#0000ff')})
        sources[url] = async () => ok(tiff)
        const res = await needle('get', `http://localhost:${ port }/u/stalledtifflate/avatar/64`, null, {headers: {accept: 'image/png,image/jpeg'}})
        assert.equal(res.headers['content-type'], 'image/png')
        assert((await sharp(res.body).stats()).channels[2].mean > 240, 'the archived picture')
    })

    it('answers an AVIF upgrade of an external image with the stored WebP, without a fetch, when the archive stalls', async function() {
        const {url, request} = external()
        const large = await sharp({create: {width: 900, height: 700, channels: 3, background: '#2266aa'}}).png().toBuffer()
        sources[url] = async () => ok(large)
        const ask = () => needle('get', `${ request }?width=800&mode=fit&format=match`, null, {headers: {accept: 'image/avif,image/webp,*/*'}})
        assert.equal((await ask()).headers['content-type'], 'image/webp', 'WebP first')
        await storeRemove(common.proxyStore, keyOf(url)) // pruned, or too large to keep
        asked = []
        const state = slow(common.uploadStore, {exists: NEVER})
        slow(patchedCommon.retentionStore, {exists: NEVER})
        const t0 = Date.now()
        const res = await ask()
        assert(Date.now() - t0 < STORE_OP_TIMEOUT_MS, 'one short wait for all the stores')
        assert.equal(res.headers['content-type'], 'image/webp')
        assert.deepEqual(asked, [], 'a store that does not answer is no reason to fetch')
        assert.equal(state.since.length, 1, 'and is not asked twice')
    })

    it('serves an avatar in a format only the renderer knows when the archive is slow to say no', async function() {
        const url = `https://stalled.example.com/tiff-${ Date.now() }`
        mockProfiles.stalledtiff = {...mockProfiles.foo, name: 'stalledtiff', metadata: {profile: {profile_image: url}}}
        undos.push(() => { delete mockProfiles.stalledtiff })
        const tiff = await sharp({create: {width: 64, height: 64, channels: 3, background: '#ff0000'}}).tiff().toBuffer()
        slow(patchedCommon.retentionStore, {exists: STORE_OP_TIMEOUT_MS - 130})
        sources[url] = async () => ok(tiff)
        const res = await needle('get', `http://localhost:${ port }/u/stalledtiff/avatar/64`)
        const {channels} = await sharp(res.body).stats()
        assert(channels[0].mean > 240 && channels[1].mean < 20, 'the avatar, not the default one')
    })

    it('purges no copies of an avatar that it does not keep', async function() {
        const url = `https://stalled.example.com/unkept-${ Date.now() }.png`
        mockProfiles.stalledunkept = {...mockProfiles.foo, name: 'stalledunkept', metadata: {profile: {profile_image: url}}}
        undos.push(() => { delete mockProfiles.stalledunkept })
        slow(patchedCommon.retentionStore, {exists: NEVER})
        sources[url] = async () => ok(mirrored)
        const purged = await purgedDuring(() => needle('get', `http://localhost:${ port }/u/stalledunkept/avatar/64`))
        assert.deepEqual(purged, [])
        assert.equal(await storeExists(common.proxyStore, getUrlHashKey(url)), false)
    })

    for (const [kind, path, field] of [['avatar', 'avatar/64', 'profile_image'], ['cover', 'cover', 'cover_image']]) {
        it(`serves an archived ${ kind } whose read answers late when its upstream is gone`, async function() {
            const url = `https://stalled.example.com/${ kind }-${ Date.now() }.png`
            const name = `stalled${ kind }`
            mockProfiles[name] = {...mockProfiles.foo, name, metadata: {profile: {[field]: url}}}
            undos.push(() => { delete mockProfiles[name] })
            const mark = await picture(64, 64, '#ff0000')
            slow(patchedCommon.retentionStore, {read: STORE_OP_TIMEOUT_MS + 250}, {key: getUrlHashKey(url), bytes: mark})
            const res = await needle('get', `http://localhost:${ port }/u/${ name }/${ path }`)
            assert.equal(res.statusCode, 200)
            const {channels} = await sharp(res.body).stats()
            assert(channels[0].mean > 240 && channels[1].mean < 20, 'the archived image, not the default one')
            assert.equal(res.headers['cache-control'], 'public,max-age=3600')
        })
    }
})
