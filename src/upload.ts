/** Uploads file to blob store. */
import {PrivateKey, PublicKey, Signature} from '@ecency/sdk/hive'
import Busboy from 'busboy'
import config from 'config'
import {createHash} from 'crypto'
import * as http from 'http'
import * as multihash from 'multihashes'
import {URL} from 'url'

import {accountBlacklist} from './blacklist'
import {getAccount, getProfile, getRatelimit, HiveAccount, HiveAccountAuthority, KoaContext, redisClient, uploadStore} from './common'
import {APIError} from './error'
import {logger} from './logger'
import {budgetSignal, UPLOAD_DEADLINE_MS, UPLOAD_PUT_RESERVE_MS, uploadDedupeBudgetMs} from './constants'
import {AcceptedContentTypes, isStoreAbort, mimeMagic, readStream, storeExistsBounded, storeWrite} from './utils'

const SERVICE_URL = new URL(config.get('service_url'))
const MAX_IMAGE_SIZE = Number.parseInt(config.get('max_image_size'))
if (!Number.isFinite(MAX_IMAGE_SIZE)) {
    throw new Error('Invalid max image size')
}
const UPLOAD_LIMITS = config.get('upload_limits') as any

/**
 * True when `signature` was produced by a key that satisfies this authority on
 * its own.
 *
 * A key only counts when its own weight reaches the threshold, so a low-weight
 * key meant to be combined with others cannot authorise an upload by itself.
 * This mirrors the direct upload path below.
 */
function authoritySignedBy(
    authority: HiveAccountAuthority | undefined,
    hash: Buffer,
    signature: Signature,
): boolean {
    if (!authority || !Array.isArray(authority.key_auths)) {
        return false
    }
    for (const [key, weight] of authority.key_auths) {
        if (weight < authority.weight_threshold) {
            continue
        }
        try {
            if (PublicKey.fromString(key).verify(hash, signature)) {
                return true
            }
        } catch (cause) {
            // A key we cannot parse is not a reason to abandon the remaining ones.
            continue
        }
    }
    return false
}

/**
 * Public key for the app's configured posting WIF, or undefined when that WIF is
 * unset or unparseable.
 *
 * Derived once, and deliberately non-fatal: `PrivateKey.fromString('')` throws
 * ("Private key network id mismatch"), so deriving it per request meant an unset
 * or rotated-out WIF failed every HiveSigner upload with a 500 before any
 * verification ran. A missing WIF only means this one check is unavailable; the
 * token can still verify against the account's own keys or the delegate's.
 */
const broadcasterPubKey: PublicKey | undefined = (() => {
    const wif = UPLOAD_LIMITS.app_posting_wif
    if (!wif) {
        return undefined
    }
    try {
        return PrivateKey.fromString(wif).createPublic()
    } catch (cause) {
        logger.error({cause}, 'upload_limits.app_posting_wif is set but is not a valid private key')
        return undefined
    }
})()

type AuthorityType = 'posting' | 'active'

/**
 * Authority levels at which `account` has granted `delegate` enough weight to act
 * alone.
 *
 * The level is returned rather than a boolean because a delegation is satisfied
 * only by the delegate's authority at the SAME level. Collapsing the two lets an
 * account that delegated only active authority be acted on with the delegate's
 * posting key, which is the weaker and far more widely held of the two.
 */
function delegatedAuthorityTypes(account: HiveAccount, delegate: string): AuthorityType[] {
    const types: AuthorityType[] = []
    for (const type of ['posting', 'active'] as AuthorityType[]) {
        const authority: HiveAccountAuthority = account[type]
        if (!authority || !Array.isArray(authority.account_auths)) {
            continue
        }
        for (const [name, weight] of authority.account_auths) {
            if (name === delegate && weight >= authority.weight_threshold) {
                types.push(type)
                break
            }
        }
    }
    return types
}

if (new URL('http://blä.se').toString() !== 'http://xn--bl-wia.se/') {
    throw new Error('Incompatible node.js version, must be compiled with ICU support')
}

/**
 * Parse multi-part request and return first file found.
 */
async function parseMultipart(request: http.IncomingMessage) {
    return new Promise<{stream: NodeJS.ReadableStream, mime: string, name: string}>((resolve, reject) => {
        const form = Busboy({
            headers: request.headers,
            limits: {
                files: 1,
                fileSize: MAX_IMAGE_SIZE,
            }
        })
        form.on('file', (field, stream, info) => {
            const raw = info.filename || ''
            const name = raw.replace(/[^a-z0-9.]/gi, '_').replace(/_{2,}/g, '_').toLowerCase()
            resolve({stream, mime: info.mimeType, name})
        })
        form.on('error', reject)
        form.on('finish', () => {
            reject(new APIError({code: APIError.Code.FileMissing}))
        })
        request.pipe(form)
    })
}

const b64uLookup = {
    '/': '_', _: '/', '+': '-', '-': '+', '=': '.', '.': '=',
}
function b64uToB64 (str: string) {
    const tt = str.replace(/(-|_|\.)/g, function(m) { return b64uLookup[m]})
    return tt
}
/**
 * Bounds an account, rate-limit or profile lookup so the store keeps its PUT
 * reserve: the lookups must settle by `deadlineAt - UPLOAD_PUT_RESERVE_MS`.
 *
 * They run on the same edge clock as the write, with up to three attempts per
 * RPC, so without this a slow-but-successful lookup could leave the PUT nothing
 * or run past the edge before the handler answered. Past the bound the upload
 * answers 503, which clients treat as temporary. The lookup itself is not
 * cancellable and finishes in the background; its late result is dropped.
 */
export function withinLookupBudget<T>(lookup: Promise<T>, deadlineAt: number): Promise<T> {
    lookup.catch(() => undefined)
    const ms = deadlineAt - UPLOAD_PUT_RESERVE_MS - Date.now()
    const timedOut = () => new APIError({code: APIError.Code.LookupTimeout, message: 'Account lookup timed out'})
    if (ms <= 0) { return Promise.reject(timedOut()) }
    let timer: NodeJS.Timeout | undefined
    const bound = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(timedOut()), ms) })
    return Promise.race([lookup, bound]).finally(() => clearTimeout(timer))
}

/**
 * Writes an upload unless the store already has it, within `deadlineAt`.
 *
 * The key is the content hash, so writing an existing image again is harmless:
 * a dedupe HEAD that stalls or fails reads as absent and the PUT goes ahead
 * rather than failing the upload, and the HEAD is skipped outright when the
 * lookups before it left no more than the PUT reserve. The PUT runs on the
 * upload store's write client (longer floors, retries) and is aborted at the
 * deadline, which answers
 * 504 so the client can tell a slow store from a broken upload.
 */
async function storeUpload(ctx: KoaContext, key: string, data: Buffer, uploader: string, deadlineAt: number) {
    const dedupeMs = uploadDedupeBudgetMs(deadlineAt)
    if (dedupeMs > 0 && await storeExistsBounded(uploadStore, key, AbortSignal.timeout(dedupeMs), ctx.log, 'upload dedupe')) {
        ctx.log.debug('key %s already exists in store', key)
        return
    }
    try {
        await storeWrite(uploadStore, key, data, budgetSignal(deadlineAt, UPLOAD_DEADLINE_MS))
    } catch (cause) {
        ctx.log.error({ err: cause, key, uploader }, 'failed to write uploaded image to storage')
        const code = isStoreAbort(cause) ? APIError.Code.StoreTimeout : APIError.Code.InternalError
        throw new APIError({ cause: cause as Error, code, message: 'Failed to store uploaded image' })
    }
}

/**
 * A signed message carrying a `code_challenge` key (any value, null and empty
 * included) is a PKCE code, good only through HiveSigner's token exchange,
 * which checks the matching verifier. Upload never sees the verifier, so it
 * refuses such a token; otherwise the challenge would protect nothing here.
 */
function hasPkceChallenge(signedMessage: object): boolean {
    return Object.prototype.hasOwnProperty.call(signedMessage, 'code_challenge')
}

/**
 * Token from an `Authorization: Bearer <token>` header, or undefined when the
 * header is absent, uses another scheme or carries an empty token.
 */
function bearerToken(header: string): string | undefined {
    const match = /^bearer\s+(\S+)\s*$/i.exec(header)
    return match ? match[1] : undefined
}

/**
 * Decodes a base64url token to its JSON. The parse error is deliberately not
 * attached as `cause`: its message quotes the token text, and causes reach logs
 * and Sentry.
 */
export function decodeHsToken(token: string): any {
    try {
        return JSON.parse(Buffer.from(b64uToB64(token), 'base64').toString())
    } catch {
        throw new APIError({code: APIError.Code.InvalidSignature, message: 'Malformed access token'})
    }
}

export async function uploadHsHandler(ctx: KoaContext) {
    ctx.tag({handler: 'hsupload'})
    let validSignature = false
    ctx.log.warn('uploadHsHandler triggered for %s', ctx.get('Origin'))

    APIError.assert(ctx.method === 'POST', {code: APIError.Code.InvalidMethod})
    // The path token wins when both are present: it is the form every shipped
    // client sends, and a header is only read when the path carries none.
    const token = ctx.params['accesstoken'] || bearerToken(ctx.get('authorization'))
    APIError.assertParams({accesstoken: token}, ['accesstoken'])
    APIError.assert(ctx.get('content-type').includes('multipart/form-data'),
                    {message: 'Only multipart uploads are supported'})
    const contentLength = Number.parseInt(ctx.get('content-length'))

    APIError.assert(Number.isFinite(contentLength),
                    APIError.Code.LengthRequired)

    APIError.assert(contentLength <= MAX_IMAGE_SIZE,
                    APIError.Code.PayloadTooLarge)

    const file = await parseMultipart(ctx.req)
    if (!file.name || !file.name.includes('.')) {
        const ext = file && file.mime && file.mime.split('/')[1] || 'png'
        file.name = `image-${Date.now()}.${ext}`
    }
    const data = await readStream(file.stream)
    // the edge's first-byte timer starts once the body is in
    const storeDeadlineAt = Date.now() + UPLOAD_DEADLINE_MS

    // extra check if client manges to lie about the content-length
    APIError.assert((file.stream as any).truncated !== true,
                    APIError.Code.PayloadTooLarge)

    APIError.assert(AcceptedContentTypes.includes(file.mime), APIError.Code.InvalidImage)

    const actualMime = await mimeMagic(data)
    APIError.assert(AcceptedContentTypes.includes(actualMime), APIError.Code.InvalidImage)
    APIError.assert(actualMime !== 'image/svg+xml' && actualMime !== 'image/svg', APIError.Code.InvalidImage)

    const imageHash = createHash('sha256')
        .update('ImageSigningChallenge')
        .update(data)
        .digest()

    const tokenObj = decodeHsToken(token!)
    const signedMessage = tokenObj && tokenObj.signed_message
    if (
        tokenObj
        && Array.isArray(tokenObj.authors)
        && typeof tokenObj.authors[0] === 'string'
        && tokenObj.authors[0]
        && Array.isArray(tokenObj.signatures)
        && typeof tokenObj.signatures[0] === 'string'
        && tokenObj.signatures[0]
        && signedMessage
        && signedMessage.type
        && ['login', 'posting', 'offline', 'code', 'refresh']
        .includes(signedMessage.type)
        && signedMessage.app
        && !hasPkceChallenge(signedMessage)
    ) {

        const signature = tokenObj.signatures[0]
        const message = JSON.stringify({
                signed_message: signedMessage,
                authors: tokenObj.authors,
                timestamp: tokenObj.timestamp,
        })
        const hash = createHash('sha256').update(message).digest()
        const username = tokenObj.authors[0].toLowerCase()

        const [account]: HiveAccount[] = await withinLookupBudget(getAccount(username), storeDeadlineAt)
        APIError.assert(account, APIError.Code.NoSuchAccount)
        ctx.log.warn('uploading app %s', signedMessage.app)

        APIError.assert(username === account.name, APIError.Code.InvalidSignature)
        let parsedSignature: Signature
        try {
            parsedSignature = Signature.from(signature)
        } catch (cause) {
            throw new APIError({code: APIError.Code.InvalidSignature, cause})
        }

        // 1. Signed by the app's configured posting key, i.e. a token minted by
        // us, including the offline-renew path.
        if (broadcasterPubKey && broadcasterPubKey.verify(hash, parsedSignature)) {
            validSignature = true
        }

        // 2. Signed by one of the account's own keys. Owner is deliberately
        // excluded, matching the direct upload path: using it for routine
        // operations is an anti-pattern.
        if (!validSignature) {
            validSignature = authoritySignedBy(account.posting, hash, parsedSignature)
                || authoritySignedBy(account.active, hash, parsedSignature)
        }

        // 3. Signed by the app account the user has delegated to.
        //
        // Delegation on its own is NOT proof of anything: it establishes who MAY
        // act for this account, not that this request came from them. Previously
        // finding app_account in account_auths set validSignature directly, so
        // any caller naming an account that had ever authorised the app was
        // accepted with an arbitrary signature.
        //
        // Verifying against the delegate's own on-chain keys also survives a
        // rotation of the app key, which trusting app_posting_wif alone does not.
        const delegatedTypes = validSignature
            ? []
            : delegatedAuthorityTypes(account, UPLOAD_LIMITS.app_account)
        if (delegatedTypes.length > 0) {
            const [appAccount]: HiveAccount[] = await withinLookupBudget(getAccount(UPLOAD_LIMITS.app_account), storeDeadlineAt)
            if (appAccount) {
                // Same authority level only: a posting delegation is not satisfied
                // by the delegate's active key, and an active delegation is not
                // satisfied by the delegate's weaker posting key.
                validSignature = delegatedTypes.some(
                    (type) => authoritySignedBy(appAccount[type], hash, parsedSignature))
            } else {
                ctx.log.error({app: UPLOAD_LIMITS.app_account},
                    'could not load app account to verify a delegated token')
            }
        }

        APIError.assert(validSignature, APIError.Code.InvalidSignature)
        APIError.assert(!accountBlacklist.includes(account.name), APIError.Code.Blacklisted)

        if (redisClient) {
            try {
                const limit = await withinLookupBudget(getRatelimit(account.name, UPLOAD_LIMITS.max, UPLOAD_LIMITS.duration), storeDeadlineAt)
                APIError.assert(limit.remaining > 0, APIError.Code.QoutaExceeded)
            } catch (error) {
                if (error instanceof APIError) throw error
                ctx.log.error(error, 'unable to enforce upload rate limits')
                throw new APIError({ code: APIError.Code.InternalError, message: 'Rate limiting unavailable' })
            }
        }

        // Use get_profile for accurate reputation (get_accounts returns incorrect data)
        const profile = await withinLookupBudget(getProfile(username, false), storeDeadlineAt)
        APIError.assert(profile && profile.reputation >= UPLOAD_LIMITS.reputation, APIError.Code.Deplorable)

        const key = 'D' + multihash.toB58String(multihash.encode(imageHash, 'sha2-256'))
        const url = new URL(`${ key }/${ file.name }`, SERVICE_URL)

        await storeUpload(ctx, key, data, account.name, storeDeadlineAt)

        ctx.log.info({uploader: account.name, size: data.byteLength}, 'image uploaded')

        ctx.status = 200
        ctx.body = {url}
    } else {
        // A token of the wrong shape used to fall through with no body (a 404).
        throw new APIError({code: APIError.Code.InvalidSignature, message: 'Malformed access token'})
    }
}

export async function uploadHandler(ctx: KoaContext) {
    ctx.tag({handler: 'upload'})

    APIError.assert(ctx.method === 'POST', {code: APIError.Code.InvalidMethod})
    APIError.assertParams(ctx.params, ['username', 'signature'])

    APIError.assert(ctx.get('content-type').includes('multipart/form-data'),
                    {message: 'Only multipart uploads are supported'})

    const contentLength = Number.parseInt(ctx.get('content-length'))

    APIError.assert(Number.isFinite(contentLength),
                    APIError.Code.LengthRequired)

    APIError.assert(contentLength <= MAX_IMAGE_SIZE,
                    APIError.Code.PayloadTooLarge)

    const file = await parseMultipart(ctx.req)
    if (!file.name || !file.name.includes('.')) {
        const ext = file && file.mime && file.mime.split('/')[1] || 'png'
        file.name = `image-${Date.now()}.${ext}`
    }
    const data = await readStream(file.stream)
    // the edge's first-byte timer starts once the body is in
    const storeDeadlineAt = Date.now() + UPLOAD_DEADLINE_MS

    // extra check if client manges to lie about the content-length
    APIError.assert((file.stream as any).truncated !== true,
                    APIError.Code.PayloadTooLarge)

    const actualMime2 = await mimeMagic(data)
    APIError.assert(AcceptedContentTypes.includes(actualMime2), APIError.Code.InvalidImage)
    APIError.assert(actualMime2 !== 'image/svg+xml' && actualMime2 !== 'image/svg', APIError.Code.InvalidImage)

    const imageHash = createHash('sha256')
        .update('ImageSigningChallenge')
        .update(data)
        .digest()

    const [account]: HiveAccount[] = await withinLookupBudget(getAccount(ctx.params['username'].toLowerCase()), storeDeadlineAt)
    APIError.assert(account, APIError.Code.NoSuchAccount)

    let validSignature = false
    let publicKey: string | undefined

    if (ctx.params['signature'].startsWith('hive')) {
        const signature = ctx.params['signature'].replace('hive', '').replace('signer', '')
        const decoded = Buffer.from(signature, 'base64').toString()
        const tokenObj = JSON.parse(decoded)
        const signedMessage = tokenObj.signed_message

        if (
            tokenObj.authors
            && tokenObj.authors[0]
            && tokenObj.signatures
            && tokenObj.signatures[0]
            && signedMessage
            && signedMessage.type
            && ['login', 'posting', 'offline', 'code', 'refresh']
              .includes(signedMessage.type)
            && signedMessage.app
            && !hasPkceChallenge(signedMessage)
          ) {
                // A token authenticates the account it names, and nothing else.
                // Without this the app-signed branch below accepts a token minted
                // for one account submitted under any other account's URL: the
                // signature still verifies (it is the app's key), while the quota,
                // reputation gate and attribution all use the URL account. The
                // /hs/ handler has always asserted this; this path had not.
                APIError.assert(
                    String(tokenObj.authors[0]).toLowerCase() === account.name,
                    APIError.Code.InvalidSignature,
                )
                const message = JSON.stringify({
                    signed_message: signedMessage,
                    authors: tokenObj.authors,
                    timestamp: tokenObj.timestamp,
                })
                const signs = tokenObj.signatures[0]

                const hash = createHash('sha256').update(message).digest()

                let parsedSigns: Signature
                try {
                    parsedSigns = Signature.from(signs)
                } catch (cause) {
                    throw new APIError({code: APIError.Code.InvalidSignature, cause})
                }

                if (broadcasterPubKey && broadcasterPubKey.verify(hash, parsedSigns)) {
                    validSignature = true
                }
                // Owner excluded and weight_threshold enforced, matching the
                // key-signature path below and the /hs/ handler.
                if (!validSignature) {
                    validSignature = authoritySignedBy(account.posting, hash, parsedSigns)
                        || authoritySignedBy(account.active, hash, parsedSigns)
                }
                const delegatedTypes = validSignature
                    ? []
                    : delegatedAuthorityTypes(account, UPLOAD_LIMITS.app_account)
                if (delegatedTypes.length > 0) {
                    const [appAccount]: HiveAccount[] = await withinLookupBudget(getAccount(UPLOAD_LIMITS.app_account), storeDeadlineAt)
                    if (appAccount) {
                        validSignature = delegatedTypes.some(
                            (type) => authoritySignedBy(appAccount[type], hash, parsedSigns))
                    }
                }
            }
    } else if (ctx.params['signature'].startsWith('stndt')) {
        // Legacy test mode - removed for security
        // This authentication bypass has been disabled as it poses a critical security risk
        throw new APIError({code: APIError.Code.InvalidSignature, message: 'Legacy test mode no longer supported'})
    } else {
        let signature: Signature
        try {
            signature = Signature.from(ctx.params['signature'])
        } catch (cause) {
            throw new APIError({code: APIError.Code.InvalidSignature, cause})
        }

        try {
            publicKey = signature.getPublicKey(imageHash).toString()
        } catch (cause) {
            throw new APIError({code: APIError.Code.InvalidSignature, cause})
        }

        // Only accept posting and active keys for direct uploads.
        // Owner key is intentionally excluded — using it for routine operations
        // is a security anti-pattern (owner key compromise = full account takeover).
        const thresholdPosting = account.posting.weight_threshold
        for (const auth of account.posting.key_auths) {
            if (auth[0] === publicKey && auth[1] >= thresholdPosting) {
                validSignature = true
                break
            }
        }

        const thresholdActive = account.active.weight_threshold
        for (const auth of account.active.key_auths) {
            if (auth[0] === publicKey && auth[1] >= thresholdActive) {
                validSignature = true
                break
            }
        }
    }

    APIError.assert(validSignature, APIError.Code.InvalidSignature)
    APIError.assert(!accountBlacklist.includes(account.name), APIError.Code.Blacklisted)

    if (redisClient) {
        try {
            const limit = await withinLookupBudget(getRatelimit(account.name, UPLOAD_LIMITS.max, UPLOAD_LIMITS.duration), storeDeadlineAt)
            APIError.assert(limit.remaining > 0, APIError.Code.QoutaExceeded)
        } catch (error) {
            if (error instanceof APIError) throw error
            ctx.log.error(error, 'unable to enforce upload rate limits')
            throw new APIError({ code: APIError.Code.InternalError, message: 'Rate limiting unavailable' })
        }
    }

    // Use get_profile for accurate reputation (get_accounts returns incorrect data)
    const profile = await withinLookupBudget(getProfile(ctx.params['username'].toLowerCase(), false), storeDeadlineAt)
    APIError.assert(profile && profile.reputation >= UPLOAD_LIMITS.reputation, APIError.Code.Deplorable)

    const key = 'D' + multihash.toB58String(multihash.encode(imageHash, 'sha2-256'))
    const url = new URL(`${ key }/${ file.name }`, SERVICE_URL)

    await storeUpload(ctx, key, data, account.name, storeDeadlineAt)

    ctx.log.info({uploader: account.name, size: data.byteLength}, 'image uploaded')

    ctx.status = 200
    ctx.body = {url}
}

// NOTE: repLog10() and log10() functions removed - get_profile API now returns
// accurate reputation values directly, no conversion needed
