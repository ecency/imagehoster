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
import {DEFAULT_FALLBACK_IMAGE_URL, SERVICE_BASE_URL, STORE_OP_TIMEOUT_MS} from './../src/constants'
import * as utils from './../src/utils'
import {base58Enc, getUrlHashKey, storeWrite} from './../src/utils'
import {mockProfiles} from './index'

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
        const state = {lookups: [] as AbortSignal[], reads: [] as PassThrough[]}
        const {exists, createReadStream} = store
        undos.push(() => { store.exists = exists; store.createReadStream = createReadStream })
        const after = (ms: number | undefined, fn: () => void) => { if (ms !== NEVER) { setTimeout(fn, ms || 0) } }
        store.exists = (opts: any, cb: any) => {
            if (opts.signal) { state.lookups.push(opts.signal) }
            const key = typeof opts === 'string' ? opts : opts.key
            after(delays.exists, () => cb(null, !!holds && holds.key === key, holds && holds.bytes.length))
        }
        store.createReadStream = () => {
            const out = new PassThrough()
            state.reads.push(out)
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
    const external = () => {
        const url = `https://stalled.example.com/${ Date.now() }-${ n++ }.png`
        return {url, key: 'U' + multihash.toB58String(multihash.encode(createHash('sha1').update(url).digest(), 'sha1')), request: `http://localhost:${ port }/p/${ base58Enc(url) }`}
    }
    const IMMUTABLE = 'public,max-age=31536000,immutable'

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
        assert.equal(res.headers['cache-control'], IMMUTABLE)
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
        let lookupOver: boolean | undefined
        onAsk = () => { if (lookupOver === undefined) { lookupOver = state.lookups[0].aborted } }
        const res = await needle('get', request)
        assert.equal(await widthOf(res.body), 50)
        assert.equal(lookupOver, false, 'the upstream must be asked while the lookup still has budget')
    })

    it('serves the archived original when its lookup answers late and the upstream is gone', async function() {
        const {key, request} = external()
        slow(patchedCommon.retentionStore, {exists: STORE_OP_TIMEOUT_MS - 80}, {key, bytes: stored})
        const res = await needle('get', request)
        assert.equal(await widthOf(res.body), 40, 'the archived image, not the default one')
        assert.equal(res.headers['cache-control'], IMMUTABLE)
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

    for (const [kind, path, field] of [['avatar', 'avatar/64', 'profile_image'], ['cover', 'cover', 'cover_image']]) {
        it(`serves an archived ${ kind } whose read answers late when its upstream is gone`, async function() {
            const url = `https://stalled.example.com/${ kind }-${ Date.now() }.png`
            const name = `stalled${ kind }`
            mockProfiles[name] = {...mockProfiles.foo, name, metadata: {profile: {[field]: url}}}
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
