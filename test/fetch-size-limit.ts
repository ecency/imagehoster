import 'mocha'
import assert from 'assert'
import {getEventListeners} from 'events'
import * as fs from 'fs'
import * as http from 'http'
import needle from 'needle'
import * as path from 'path'
import * as zlib from 'zlib'
import config from 'config'

import {app} from './../src/app'
import {proxyStore} from './../src/common'
import {clearNegativeFetchCache, fetchImageWithFallbacks, isKnownDeadUrl, peekDeadUrlTtl} from './../src/fetch-image'
import {base58Enc} from './../src/utils'
import {mockProfiles} from './index'

describe('fetch size limit', function() {
    this.timeout(20000)

    const log: any = {debug() {}, info() {}, warn() {}, error() {}}
    const LIMIT = 200000
    const MB = 1024 * 1024
    const png = fs.readFileSync(path.resolve(__dirname, 'test.png'))
    // Decoders ignore what follows the image, so this is a real image of any size
    const imageOf = (bytes: number) => Buffer.concat([png, Buffer.alloc(bytes - png.length)])
    const packed = (body: Buffer) => ({headers: {'content-encoding': 'gzip'}, body: zlib.gzipSync(body)})

    let port: number
    let hits: string[] = []
    let sent = 0
    let answers: {[path: string]: (res: http.ServerResponse) => void}
    const server = http.createServer((req, res) => {
        hits.push(req.url as string)
        res.on('error', () => undefined)
        answers[req.url as string](res)
    })
    const send = (res: http.ServerResponse, answer: {headers?: any, body: Buffer}) => {
        res.writeHead(200, {'content-type': 'image/png', ...answer.headers})
        res.end(answer.body)
    }
    // Writes `chunk` until `total` bytes are sent or the other side is gone
    const stream = (res: http.ServerResponse, chunk: Buffer, total: number) => {
        const write = () => {
            while (!res.destroyed && sent < total) {
                sent += chunk.length
                if (!res.write(chunk)) { return }
            }
            if (!res.destroyed) { res.end() }
        }
        res.on('drain', write)
        write()
    }

    // Every request but the ones to the test server is recorded and refused
    const utilsModule = require('./../src/utils')
    const realFetchUrl = utilsModule.fetchUrl
    let mirrors: string[] = []

    before((done) => {
        server.listen(0, 'localhost', () => { port = (server.address() as any).port; done() })
    })
    after((done) => { server.closeAllConnections(); server.close(done) })
    beforeEach(() => {
        clearNegativeFetchCache()
        hits = []
        mirrors = []
        sent = 0
        answers = {'/default.png': (res) => send(res, {body: png})}
        utilsModule.fetchUrl = async (url: string, opts: any) => {
            if (new URL(url).hostname === 'localhost') { return realFetchUrl(url, opts) }
            mirrors.push(url)
            return {statusCode: 404, headers: {}, body: Buffer.alloc(0)}
        }
    })
    afterEach(() => { utilsModule.fetchUrl = realFetchUrl })

    const fetch = (name: string, opts: any = {}) => {
        const url = `http://localhost:${ port }${ name }`
        return fetchImageWithFallbacks(url, base58Enc(url), 'test-agent', `http://localhost:${ port }/default.png`, log,
            {maxBytes: LIMIT, ...opts})
    }
    const assertRefused = async (name: string) => {
        const result = await fetch(name)
        assert.equal(result.isFallback, true, 'the placeholder, as for any other failed fetch')
        assert.equal(Buffer.compare(result.res.body, png), 0)
        assert.deepEqual(hits, [name, '/default.png'])
        assert.deepEqual(mirrors, [], 'the walk ends at a too large original')
    }

    it('counts the body as unpacked', async function() {
        const answer = packed(Buffer.alloc(64 * MB))
        answers['/packed.png'] = (res) => send(res, answer)
        const held = () => process.memoryUsage().arrayBuffers
        const before = held()
        let peak = before
        const sampler = setInterval(() => { peak = Math.max(peak, held()) }, 2)
        try {
            await assertRefused('/packed.png')
            // unpacking must have ended too, not only the wait for it
            await new Promise((resolve) => setTimeout(resolve, 300))
        } finally {
            clearInterval(sampler)
        }
        assert(peak - before < 16 * MB, `held ${ Math.round((peak - before) / MB) }MB`)
    })

    it('stops a plain download without a length at the limit', async function() {
        answers['/plain.png'] = (res) => stream(res, Buffer.alloc(65536), 64 * MB)
        await assertRefused('/plain.png')
        assert(sent < 32 * MB, `the source could send ${ sent } bytes`)
    })

    it('counts the body as received', async function() {
        // a packed body that is longer than what it unpacks to
        const blocks = Buffer.alloc(65535, Buffer.from([0, 0, 0, 0xff, 0xff]))
        answers['/empty.png'] = (res) => {
            res.writeHead(200, {'content-type': 'image/png', 'content-encoding': 'gzip'})
            res.write(Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3]))
            stream(res, blocks, 64 * MB)
        }
        await assertRefused('/empty.png')
        assert(sent < 32 * MB, `the source could send ${ sent } bytes`)
    })

    it('closes the connection of an image it already has', async function() {
        const answer = packed(png)
        let closed: Promise<unknown> | undefined
        answers['/early.png'] = (res) => {
            closed = new Promise((resolve) => res.on('close', () => resolve('closed')))
            res.writeHead(200, {'content-type': 'image/png', ...answer.headers})
            // the answer stays open
            res.write(Buffer.concat([answer.body, Buffer.alloc(1)]))
        }
        const result = await fetch('/early.png')
        assert.equal(result.isFallback, false)
        assert.equal(Buffer.compare(result.res.body, png), 0)
        const waited = new Promise((resolve) => setTimeout(() => resolve('still open'), 1500))
        assert.equal(await Promise.race([closed, waited]), 'closed')
    })

    it('stops at the signal while the answer is still coming', async function() {
        answers['/slow.png'] = (res) => { res.writeHead(200, {'content-type': 'image/png'}); res.write(png) }
        const started = Date.now()
        const signal = AbortSignal.timeout(300)
        await assert.rejects(realFetchUrl(`http://localhost:${ port }/slow.png`, {parse_response: false, follow_max: 0, read_timeout: 5000, signal}), /deadline/)
        assert(Date.now() - started < 2500, 'no wait for the read timeout')
    })

    it('serves an answer whose content-encoding names nothing known', async function() {
        answers['/named.png'] = (res) => send(res, {headers: {'content-encoding': 'aws-chunked'}, body: png})
        const result = await fetch('/named.png')
        assert.equal(result.isFallback, false)
        assert.equal(Buffer.compare(result.res.body, png), 0)
    })

    it('refuses a larger declared length without waiting for the body', async function() {
        let closed: Promise<unknown> | undefined
        answers['/declared.png'] = (res) => {
            closed = new Promise((resolve) => res.on('close', resolve))
            res.writeHead(200, {'content-type': 'image/png', 'content-length': LIMIT + 1})
            res.write(png)
        }
        const started = Date.now()
        await assertRefused('/declared.png')
        await closed
        assert(Date.now() - started < 2000, 'neither side may run into a timeout')
    })

    it('leaves the mirrors alone and remembers the source for the full time', async function() {
        const name = '/remembered.png'
        answers[name] = (res) => send(res, {body: Buffer.alloc(LIMIT + 1)})
        await assertRefused(name)
        const url = `http://localhost:${ port }${ name }`
        assert.equal(await isKnownDeadUrl(url), true)
        assert((peekDeadUrlTtl(url) as number) > 60 * 1000, 'the size of a file is no passing failure')
    })

    it('ends the walk at a too large https version of an http image', async function() {
        const recorded = utilsModule.fetchUrl
        utilsModule.fetchUrl = (url: string, opts: any) =>
            recorded(url.replace('https://localhost', 'http://localhost'), opts)
        answers['/both.png'] = (res) => send(res, {body: imageOf(LIMIT + 1)})
        await assertRefused('/both.png')
        assert.equal(hits.filter((path) => path === '/both.png').length, 1, 'it is the same image')
    })

    it('goes on after a copy that is too large', async function() {
        // every copy but the last one, and the original itself refuses
        answers['/copy.png'] = (res) => { res.writeHead(403); res.end() }
        utilsModule.fetchUrl = async (url: string, opts: any) => {
            if (new URL(url).hostname === 'localhost') { return realFetchUrl(url.replace('https:', 'http:'), opts) }
            mirrors.push(url)
            if (!url.startsWith('https://wsrv.nl/')) { throw new utilsModule.BodyTooLargeError(LIMIT) }
            return {statusCode: 200, headers: {}, body: png}
        }
        assert.equal((await fetch('/copy.png')).isFallback, false)
        assert(mirrors.length > 1, 'a copy says nothing about the next one')
    })

    it('fails at once when the answer ends early', async function() {
        answers['/cut.png'] = (res) => {
            res.writeHead(200, {'content-type': 'image/png', 'content-length': png.length + 1})
            res.write(png, () => res.destroy())
        }
        const started = Date.now()
        await assert.rejects(realFetchUrl(`http://localhost:${ port }/cut.png`, {parse_response: false, read_timeout: 5000}))
        assert(Date.now() - started < 2000, 'no wait for the read timeout')
    })

    it('leaves nothing at the signal, which would keep the image until its time is up', async function() {
        answers['/kept.png'] = (res) => send(res, {body: png})
        for (const maxBytes of [LIMIT, 10]) {
            const signal = AbortSignal.timeout(10000)
            const fetched = realFetchUrl(`http://localhost:${ port }/kept.png`, {parse_response: false, signal, maxBytes})
            assert.equal(await fetched.then(() => 'fetched', () => 'refused'), maxBytes === LIMIT ? 'fetched' : 'refused')
            assert.deepEqual(getEventListeners(signal, 'abort'), [])
        }
    })

    it('refuses an answer that has arrived completely, on a connection that stays open', async function() {
        // an error nobody catches would end the process, and fails this test
        const agent = new http.Agent({keepAlive: true})
        answers['/small.png'] = (res) => send(res, packed(Buffer.alloc(LIMIT + 1)))
        const small = realFetchUrl(`http://localhost:${ port }/small.png`, {parse_response: false, maxBytes: LIMIT, agent})
        await assert.rejects(small, utilsModule.BodyTooLargeError)
        await new Promise((resolve) => setTimeout(resolve, 50))
        agent.destroy()
    })

    it('fails at once when the time is up before it starts', async function() {
        answers['/late.png'] = (res) => send(res, {body: png})
        const late = realFetchUrl(`http://localhost:${ port }/late.png`, {parse_response: false, signal: AbortSignal.abort()})
        await assert.rejects(Promise.race([late, new Promise((resolve) => setTimeout(resolve, 2000))]))
    })

    it('fetches an image of exactly the limit, plain and packed', async function() {
        const image = imageOf(LIMIT)
        answers['/fits.png'] = (res) => send(res, {body: image})
        answers['/fits-length.png'] = (res) => send(res, {headers: {'content-length': LIMIT}, body: image})
        answers['/fits-packed.png'] = (res) => send(res, packed(image))
        for (const name of ['/fits.png', '/fits-length.png', '/fits-packed.png']) {
            const result = await fetch(name)
            assert.equal(result.isFallback, false, name)
            assert.equal(Buffer.compare(result.res.body, image), 0, name)
        }
    })

    it('still fetches an image too large to be stored', async function() {
        const image = imageOf(Number(config.get('max_image_size')) + MB)
        answers['/large.png'] = (res) => send(res, {body: image})
        const result = await fetch('/large.png', {maxBytes: undefined})
        assert.equal(result.isFallback, false)
        assert.equal(result.res.body.length, image.length)
    })

    it('stores an original by its unpacked size', async function() {
        const answer = packed(imageOf(Number(config.get('max_image_size')) + MB))
        const written: string[] = []
        const realCreateWriteStream = proxyStore.createWriteStream
        ;(proxyStore as any).createWriteStream = function(opts: any, done: any) {
            written.push(opts.key || opts)
            return realCreateWriteStream.call(this, opts, done)
        }
        const source = (name: string) => `http://localhost:${ port }/${ name }.png`
        for (const name of ['proxied', 'avatar', 'cover']) { answers[`/${ name }.png`] = (res) => send(res, answer) }
        mockProfiles.packedpictures = {...mockProfiles.healthy, name: 'packedpictures', metadata: {profile: {
            name: 'Packed', profile_image: source('avatar'), cover_image: source('cover'),
        }}}
        const appServer = http.createServer(app.callback())
        await new Promise<void>((resolve) => appServer.listen(0, 'localhost', resolve))
        try {
            const base = `http://localhost:${ (appServer.address() as any).port }`
            const paths = [`/p/${ base58Enc(source('proxied')) }?width=100&mode=fit`, '/u/packedpictures/avatar', '/u/packedpictures/cover']
            for (const requested of paths) {
                written.length = 0
                const res = await needle('get', base + requested)
                assert.equal(res.statusCode, 200, requested)
                assert.match(String(res.headers['content-type']), /^image/, requested)
                assert.equal(written.length, 1, `${ requested } stores its render and nothing else: ${ written }`)
            }
        } finally {
            proxyStore.createWriteStream = realCreateWriteStream
            delete mockProfiles.packedpictures
            await new Promise((resolve) => appServer.close(resolve))
        }
    })
})
