import {AddressInfo} from 'net'
import 'mocha'
import assert from 'assert'
import * as http from 'http'
import needle from 'needle'
import * as path from 'path'
import * as fs from 'fs'
import * as crypto from 'crypto'
import {PrivateKey} from '@ecency/sdk/hive'

import {app} from './../src/app'

import {APP_ACCOUNT, testKeys} from './index'

export async function uploadImage(data: Buffer, port: number) {
    return new Promise<any>((resolve, reject) => {
        // Compute the signature the same way the server does:
        // sha256('ImageSigningChallenge' + image_data)
        const imageHash = crypto.createHash('sha256')
            .update('ImageSigningChallenge')
            .update(data)
            .digest()

        const signature = testKeys.foo.sign(Buffer.from(imageHash)).toString()

        const payload = {
            foo: 'bar',
            image_file: {
                filename: 'test.jpg',
                buffer: data,
                content_type: 'image/jpeg',
            },
        }
        needle.post(`:${ port }/foo/${ signature }`, payload, {multipart: true}, function (error, response, body) {
            if (error) {
                reject(error)
            } else {
                resolve({response, body})
            }
        })
    })
}

describe('upload lookup budget', function() {
    it('answers 503 when a lookup runs into the PUT reserve, and passes results through otherwise', async function() {
        const {withinLookupBudget} = await import('./../src/upload')
        const {APIError} = await import('./../src/error')
        const {UPLOAD_PUT_RESERVE_MS} = await import('./../src/constants')
        const t0 = Date.now()
        await assert.rejects(
            withinLookupBudget(new Promise(() => undefined), Date.now() + UPLOAD_PUT_RESERVE_MS + 60),
            (err: any) => err.statusCode === 503 && err.code === APIError.Code.LookupTimeout,
        )
        const elapsed = Date.now() - t0
        assert(elapsed >= 40 && elapsed < 1000, `released at the bound, took ${ elapsed }ms`)
        await assert.rejects(withinLookupBudget(Promise.resolve(1), Date.now() + UPLOAD_PUT_RESERVE_MS - 1),
            (err: any) => err.statusCode === 503, 'no time above the reserve: fail fast')
        assert.equal(await withinLookupBudget(Promise.resolve('ok'), Date.now() + UPLOAD_PUT_RESERVE_MS + 5000), 'ok')
        await assert.rejects(withinLookupBudget(Promise.reject(new Error('rpc down')), Date.now() + UPLOAD_PUT_RESERVE_MS + 5000),
            /rpc down/, 'a lookup error is not masked')
    })
})

describe('upload', function() {
    const port = 63205
    const server = http.createServer(app.callback())

    before((done) => { server.listen(port, 'localhost', done) })
    after((done) => { server.close(done) })

    it('should upload image', async function() {
        this.slow(500)
        const file = path.resolve(__dirname, 'test.jpg')
        const data = fs.readFileSync(file)
        const {response, body} = await uploadImage(data, port)
        assert.equal(response.statusCode, 200)
        const {url} = body
        const [key, fname] = url.split('/').slice(-2)
        assert.equal(key, 'DQmZi174Xz96UrRVBMNRHb6A2FfU3z1HRPwPPQCgSMgdiUT')
        assert.equal(fname, 'test.jpg')
        const res = await needle('get', `:${ port }/${ key }/bla.bla`)
        assert.equal(res.statusCode, 200)
        assert(crypto.timingSafeEqual(res.body, data), 'file same')
    })

    it('still stores the upload when the dedupe lookup stalls', async function() {
        // the key is the content hash, so a HEAD that never answers must not fail
        // the upload: it reads as absent after one store budget and the PUT goes ahead
        const {uploadStore} = await import('./../src/common')
        const data = Buffer.concat([fs.readFileSync(path.resolve(__dirname, 'test.jpg')), Buffer.from(`stall-${ Date.now() }`)])
        const realExists = uploadStore.exists
        let hung = 0
        ;(uploadStore as any).exists = () => { hung++ } // never calls back
        const t0 = Date.now()
        try {
            const {response, body} = await uploadImage(data, port)
            assert.equal(response.statusCode, 200)
            assert(hung >= 1, 'the stalled lookup was attempted')
            assert(Date.now() - t0 < 4000, 'the stalled lookup costs at most UPLOAD_DEDUPE_TIMEOUT_MS')
            ;(uploadStore as any).exists = realExists
            const key = body.url.split('/').slice(-2)[0]
            const res = await needle('get', `:${ port }/${ key }/x.jpg`)
            assert.equal(res.statusCode, 200)
            assert(res.body.equals(data), 'the upload was written')
        } finally {
            ;(uploadStore as any).exists = realExists
        }
    })

    it('should reject invalid signature', async function() {
        this.slow(500)
        const file = path.resolve(__dirname, 'test.jpg')
        const data = fs.readFileSync(file)

        // Sign different data than what we upload
        const fakeHash = crypto.createHash('sha256')
            .update('ImageSigningChallenge')
            .update('this is not the image data')
            .digest()
        const badSignature = testKeys.foo.sign(Buffer.from(fakeHash)).toString()

        const payload = {
            image_file: {
                filename: 'test.jpg',
                buffer: data,
                content_type: 'image/jpeg',
            },
        }
        const res = await needle('post', `:${ port }/foo/${ badSignature }`, payload, {multipart: true})
        assert.equal(res.statusCode, 400)
        assert.equal(res.body.error.name, 'invalid_signature')
    })

    it('should reject non-existent account', async function() {
        this.slow(500)
        const file = path.resolve(__dirname, 'test.jpg')
        const data = fs.readFileSync(file)

        const imageHash = crypto.createHash('sha256')
            .update('ImageSigningChallenge')
            .update(data)
            .digest()
        const signature = testKeys.foo.sign(Buffer.from(imageHash)).toString()

        const payload = {
            image_file: {
                filename: 'test.jpg',
                buffer: data,
                content_type: 'image/jpeg',
            },
        }
        const res = await needle('post', `:${ port }/nonexistent/${ signature }`, payload, {multipart: true})
        assert.equal(res.statusCode, 404)
        assert.equal(res.body.error.name, 'no_such_account')
    })

    it('should reject legacy stndt signature bypass', async function() {
        this.slow(500)
        const file = path.resolve(__dirname, 'test.jpg')
        const data = fs.readFileSync(file)
        const payload = {
            image_file: {
                filename: 'test.jpg',
                buffer: data,
                content_type: 'image/jpeg',
            },
        }
        const res = await needle('post', `:${ port }/foo/stndt123456`, payload, {multipart: true})
        assert.equal(res.statusCode, 400)
        assert.equal(res.body.error.name, 'invalid_signature')
    })

})


/** Any value of a code_challenge key makes a code PKCE-bound, so each must be refused. */
const PKCE_CHALLENGES: Array<[string, any]> = [
    ['real', 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'],
    ['null', null],
    ['empty', ''],
]

/**
 * Build a HiveSigner access token the way the client does: base64url of the
 * token object, where the signature covers sha256 of the canonical message.
 */
function makeHsToken(opts: {author: string, signer: any, app?: string, type?: string, timestamp?: number, extra?: object}) {
    const signedMessage = {type: opts.type || 'posting', app: opts.app || 'ecency.app', ...opts.extra}
    const authors = [opts.author]
    const timestamp = opts.timestamp || 1700000000
    const message = JSON.stringify({signed_message: signedMessage, authors, timestamp})
    const hash = crypto.createHash('sha256').update(message).digest()
    const signature = opts.signer.sign(Buffer.from(hash)).toString()
    const tokenObj = {signed_message: signedMessage, authors, timestamp, signatures: [signature]}
    return Buffer.from(JSON.stringify(tokenObj))
        .toString('base64')
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '.')
}

/** Same token shape, but the signature is over unrelated bytes so it verifies against nothing. */
function makeHsTokenWithBogusSignature(author: string) {
    const signedMessage = {type: 'posting', app: 'ecency.app'}
    const authors = [author]
    const timestamp = 1700000000
    const bogusHash = crypto.createHash('sha256').update('not the token message').digest()
    const signature = testKeys.stranger.sign(Buffer.from(bogusHash)).toString()
    const tokenObj = {signed_message: signedMessage, authors, timestamp, signatures: [signature]}
    return Buffer.from(JSON.stringify(tokenObj))
        .toString('base64')
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '.')
}

async function uploadWithHsToken(data: Buffer, port: number, token: string) {
    return new Promise<any>((resolve, reject) => {
        const payload = {
            image_file: {filename: 'test.jpg', buffer: data, content_type: 'image/jpeg'},
        }
        needle.post(`:${ port }/hs/${ token }`, payload, {multipart: true}, (error, response, body) => {
            if (error) { reject(error) } else { resolve({response, body}) }
        })
    })
}

describe('hivesigner upload auth', function() {
    const port = 63207
    const server = http.createServer(app.callback())
    let data: Buffer

    before((done) => {
        data = fs.readFileSync(path.resolve(__dirname, 'test.jpg'))
        server.listen(port, 'localhost', done)
    })
    after((done) => { server.close(done) })

    it('rejects a token whose signature verifies against nothing, even when the account delegated to the app', async function() {
        // The regression this suite exists for. Finding app_account in
        // account_auths used to set validSignature directly, so any caller
        // naming a delegating account was accepted with an arbitrary signature.
        this.slow(1000)
        const token = makeHsTokenWithBogusSignature('hsdelegator')
        const {response} = await uploadWithHsToken(data, port, token)
        assert.equal(response.statusCode, 400)
    })

    it('accepts a token signed by the account own posting key', async function() {
        this.slow(1000)
        const token = makeHsToken({author: 'hsplain', signer: testKeys.bar})
        const {response} = await uploadWithHsToken(data, port, token)
        assert.equal(response.statusCode, 200)
    })

    it('accepts a token signed by the delegate app account key when the account delegated', async function() {
        this.slow(1000)
        const token = makeHsToken({author: 'hsdelegator', signer: testKeys.app})
        const {response} = await uploadWithHsToken(data, port, token)
        assert.equal(response.statusCode, 200)
    })

    it('rejects an app-signed token for an account that has NOT delegated to the app', async function() {
        this.slow(1000)
        const token = makeHsToken({author: 'hsplain', signer: testKeys.app})
        const {response} = await uploadWithHsToken(data, port, token)
        assert.equal(response.statusCode, 400)
    })

    it('rejects a token signed by a key held only under owner authority', async function() {
        this.slow(1000)
        const token = makeHsToken({author: 'hsowneronly', signer: testKeys.bar})
        const {response} = await uploadWithHsToken(data, port, token)
        assert.equal(response.statusCode, 400)
    })

    it('rejects a token signed by a key whose weight is below the authority threshold', async function() {
        this.slow(1000)
        const token = makeHsToken({author: 'hslowweight', signer: testKeys.bar})
        const {response} = await uploadWithHsToken(data, port, token)
        assert.equal(response.statusCode, 400)
    })

    it('rejects a token for an account that does not exist', async function() {
        this.slow(1000)
        const token = makeHsToken({author: 'nosuchaccount', signer: testKeys.bar})
        const {response} = await uploadWithHsToken(data, port, token)
        assert.equal(response.statusCode, 404)
    })

    it('rejects an app-signed token when the account delegated only ACTIVE and the app signed with posting', async function() {
        // A delegation is satisfied only by the delegate's authority at the SAME
        // level. Collapsing the two let the app's weaker, far more widely held
        // posting key stand in for an active-authority delegation.
        this.slow(1000)
        const token = makeHsToken({author: 'hsactiveonly', signer: testKeys.app})
        const {response} = await uploadWithHsToken(data, port, token)
        assert.equal(response.statusCode, 400)
    })

    it('accepts an app-signed token when the account delegated ACTIVE and the app signed with its active key', async function() {
        this.slow(1000)
        const token = makeHsToken({author: 'hsactiveonly', signer: testKeys.appActive})
        const {response} = await uploadWithHsToken(data, port, token)
        assert.equal(response.statusCode, 200)
    })

    it('rejects an app active-key signature against a posting-only delegation', async function() {
        this.slow(1000)
        const token = makeHsToken({author: 'hsdelegator', signer: testKeys.appActive})
        const {response} = await uploadWithHsToken(data, port, token)
        assert.equal(response.statusCode, 400)
    })

    it('accepts a signed code without a PKCE challenge', async function() {
        this.slow(1000)
        const token = makeHsToken({author: 'hsplain', signer: testKeys.bar, type: 'code'})
        const {response} = await uploadWithHsToken(data, port, token)
        assert.equal(response.statusCode, 200)
    })

    for (const [label, challenge] of PKCE_CHALLENGES) {
        it(`rejects a signed code carrying a ${ label } code_challenge`, async function() {
            // A PKCE code is good only through HiveSigner's token exchange, which
            // checks the verifier. Upload never sees the verifier, so it refuses
            // any code that carries a challenge key at all.
            this.slow(1000)
            const token = makeHsToken({author: 'hsplain', signer: testKeys.bar, type: 'code',
                extra: {code_challenge: challenge, code_challenge_method: 'S256'}})
            const {response, body} = await uploadWithHsToken(data, port, token)
            assert.equal(response.statusCode, 400)
            assert.equal(body.error.name, 'invalid_signature')
        })
    }

    it('keeps APP_ACCOUNT aligned with the delegation fixture', function() {
        assert.equal(APP_ACCOUNT, 'ecency.app')
    })
})


async function uploadWithHiveSigParam(data: Buffer, port: number, username: string, token: string) {
    return new Promise<any>((resolve, reject) => {
        const payload = {
            image_file: {filename: 'test.jpg', buffer: data, content_type: 'image/jpeg'},
        }
        const sig = encodeURIComponent(`hive${ token }`)
        needle.post(`:${ port }/${ username }/${ sig }`, payload, {multipart: true}, (error, response, body) => {
            if (error) { reject(error) } else { resolve({response, body}) }
        })
    })
}

/** Same token, but base64 rather than base64url: this path decodes it directly. */
function makeHiveParamToken(opts: {author: string, signer: any, type?: string, extra?: object}) {
    const signedMessage = {type: opts.type || 'posting', app: 'ecency.app', ...opts.extra}
    const authors = [opts.author]
    const timestamp = 1700000000
    const message = JSON.stringify({signed_message: signedMessage, authors, timestamp})
    const hash = crypto.createHash('sha256').update(message).digest()
    const signature = opts.signer.sign(Buffer.from(hash)).toString()
    return Buffer.from(JSON.stringify({signed_message: signedMessage, authors, timestamp, signatures: [signature]}))
        .toString('base64')
}

describe('hivesigner token replay via the username path', function() {
    const port = 63208
    const server = http.createServer(app.callback())
    let data: Buffer

    before((done) => {
        data = fs.readFileSync(path.resolve(__dirname, 'test.jpg'))
        server.listen(port, 'localhost', done)
    })
    after((done) => { server.close(done) })

    it('rejects a token whose author does not match the username in the URL', async function() {
        // The app signature verifies (it is genuinely the app's key), so without
        // an author/account check the upload would be accepted and attributed to
        // the URL account, spending their quota and their abuse-report standing.
        this.slow(1000)
        const token = makeHiveParamToken({author: 'hsdelegator', signer: testKeys.appConfigured})
        const {response} = await uploadWithHiveSigParam(data, port, 'hsplain', token)
        assert.equal(response.statusCode, 400)
    })

    it('rejects a self-signed token replayed under another username', async function() {
        this.slow(1000)
        const token = makeHiveParamToken({author: 'hsplain', signer: testKeys.bar})
        const {response} = await uploadWithHiveSigParam(data, port, 'hsdelegator', token)
        assert.equal(response.statusCode, 400)
    })

    it('accepts a signed code without a PKCE challenge', async function() {
        this.slow(1000)
        const token = makeHiveParamToken({author: 'hsplain', signer: testKeys.bar, type: 'code'})
        const {response} = await uploadWithHiveSigParam(data, port, 'hsplain', token)
        assert.equal(response.statusCode, 200)
    })

    for (const [label, challenge] of PKCE_CHALLENGES) {
        it(`rejects a signed code carrying a ${ label } code_challenge`, async function() {
            this.slow(1000)
            const token = makeHiveParamToken({author: 'hsplain', signer: testKeys.bar, type: 'code',
                extra: {code_challenge: challenge, code_challenge_method: 'S256'}})
            const {response, body} = await uploadWithHiveSigParam(data, port, 'hsplain', token)
            assert.equal(response.statusCode, 400)
            assert.equal(body.error.name, 'invalid_signature')
        })
    }

    it('still accepts a token whose author matches the username', async function() {
        this.slow(1000)
        const token = makeHiveParamToken({author: 'hsplain', signer: testKeys.bar})
        const {response} = await uploadWithHiveSigParam(data, port, 'hsplain', token)
        assert.equal(response.statusCode, 200)
    })
})

/** Posts an upload to an arbitrary path with optional headers, for the header-token tests. */
async function uploadTo(data: Buffer, port: number, urlPath: string, headers: {[key: string]: string} = {}) {
    return new Promise<any>((resolve, reject) => {
        const payload = {
            image_file: {filename: 'test.jpg', buffer: data, content_type: 'image/jpeg'},
        }
        needle.post(`:${ port }${ urlPath }`, payload, {multipart: true, headers}, (error, response, body) => {
            if (error) { reject(error) } else { resolve({response, body}) }
        })
    })
}

describe('hivesigner token in the Authorization header', function() {
    let port: number
    const server = http.createServer(app.callback())
    let data: Buffer
    let token: string

    before((done) => {
        data = fs.readFileSync(path.resolve(__dirname, 'test.jpg'))
        token = makeHsToken({author: 'hsplain', signer: testKeys.bar})
        server.listen(0, 'localhost', () => {
            port = (server.address() as AddressInfo).port
            done()
        })
    })
    after((done) => { server.close(done) })

    it('uploads on POST /hs with a Bearer token, same response as the path form', async function() {
        this.slow(1000)
        const viaPath = await uploadTo(data, port, `/hs/${ token }`)
        const viaHeader = await uploadTo(data, port, '/hs', {Authorization: `Bearer ${ token }`})
        assert.equal(viaHeader.response.statusCode, 200)
        assert.deepEqual(viaHeader.body, viaPath.body)
    })

    it('refuses a Bearer code that carries a PKCE challenge', async function() {
        this.slow(1000)
        const token = makeHsToken({author: 'hsplain', signer: testKeys.bar, type: 'code',
            extra: {code_challenge: PKCE_CHALLENGES[0][1], code_challenge_method: 'S256'}})
        const {response, body} = await uploadTo(data, port, '/hs', {Authorization: `Bearer ${ token }`})
        assert.equal(response.statusCode, 400)
        assert.equal(body.error.name, 'invalid_signature')
    })

    it('uploads on POST /webp/hs with a Bearer token', async function() {
        this.slow(1000)
        const {response, body} = await uploadTo(data, port, '/webp/hs', {Authorization: `Bearer ${ token }`})
        assert.equal(response.statusCode, 200)
        assert.ok(body.url)
    })

    it('treats the Bearer scheme case-insensitively', async function() {
        this.slow(1000)
        const {response} = await uploadTo(data, port, '/hs', {Authorization: `bEaReR ${ token }`})
        assert.equal(response.statusCode, 200)
    })

    it('still accepts the path form on /hs/:token and /webp/hs/:token', async function() {
        this.slow(1000)
        assert.equal((await uploadTo(data, port, `/hs/${ token }`)).response.statusCode, 200)
        assert.equal((await uploadTo(data, port, `/webp/hs/${ token }`)).response.statusCode, 200)
    })

    it('rejects POST /hs and /webp/hs without a token as a missing param', async function() {
        for (const p of ['/hs', '/webp/hs']) {
            const {response, body} = await uploadTo(data, port, p)
            assert.equal(response.statusCode, 400, p)
            assert.equal(body.error.name, 'missing_param', p)
        }
    })

    it('rejects a non-Bearer scheme and an empty Bearer', async function() {
        for (const header of ['Basic xyz', 'Bearer', 'Bearer ', 'Bearer   ']) {
            const {response, body} = await uploadTo(data, port, '/hs', {Authorization: header})
            assert.equal(response.statusCode, 400, header)
            assert.equal(body.error.name, 'missing_param', header)
        }
    })

    it('rejects a malformed Bearer token with 400 invalid_signature, not a 500', async function() {
        const b64 = (value: any) => Buffer.from(JSON.stringify(value)).toString('base64')
        const good = {signed_message: {type: 'posting', app: 'ecency.app'}, authors: ['hsplain'], signatures: ['sig']}
        const bad = [
            'not-a-token',
            Buffer.from('{"authors":').toString('base64'),
            b64({}),
            b64(null),
            b64({...good, authors: [1]}),
            b64({...good, authors: {0: {}}}),
            b64({...good, authors: 'hsplain'}),
            b64({...good, signatures: [{}]}),
            b64({...good, signatures: {0: 'sig'}}),
        ]
        for (const value of bad) {
            const {response, body} = await uploadTo(data, port, '/hs', {Authorization: `Bearer ${ value }`})
            assert.equal(response.statusCode, 400, value)
            assert.equal(body.error.name, 'invalid_signature', value)
        }
    })

    it('does not carry the token text on the error for an unparseable token', async function() {
        const {decodeHsToken} = await import('./../src/upload')
        const secret = 'SECRETTOKENTEXT'
        let thrown: any
        try { decodeHsToken(Buffer.from(`{${ secret }`).toString('base64')) } catch (err) { thrown = err }
        assert.ok(thrown, 'expected a throw')
        assert.equal(thrown.cause, undefined)
        assert.ok(!String(thrown.message).includes(secret))
        assert.equal(thrown.toJSON().name, 'invalid_signature')
    })

    it('lets the path token win when both are present', async function() {
        this.slow(1000)
        const good = await uploadTo(data, port, `/hs/${ token }`, {Authorization: 'Bearer garbage'})
        assert.equal(good.response.statusCode, 200)
        const bad = await uploadTo(data, port, `/hs/${ makeHsTokenWithBogusSignature('hsplain') }`, {Authorization: `Bearer ${ token }`})
        assert.equal(bad.response.statusCode, 400)
    })
})
