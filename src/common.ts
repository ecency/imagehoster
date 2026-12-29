/** Misc shared instances. */
import {callRPC, config as hiveTxConfig} from '@ecency/sdk/hive'
import {AbstractBlobStore} from 'abstract-blob-store'
import cluster from 'cluster'
import config from 'config'
import { RouterContext } from '@koa/router'
import { createClient } from 'redis'
import {cache} from './cache'
import {APIError} from './error'
import {logger} from './logger'
import {imageRecord, noteProfileImages} from './profile-change'

const numWorkers = Number.parseInt(config.get('num_workers'))
const isPrimaryOnly = cluster.isPrimary && numWorkers > 1

/** Koa context extension with explicit property types. */
export interface KoaContext extends RouterContext {
    log: typeof logger
    tag: (metadata: any) => void
    req_id: string
    start_time: [number, number]
    imageKey?: string
    normalizedUrl?: string
    fallbackUsed?: boolean
    api_error?: APIError
    referrer?: string // Koa request referrer alias
}

/** Minimal Hive account type for signature verification. */
export interface HiveAccountAuthority {
    weight_threshold: number
    account_auths: Array<[string, number]>
    key_auths: Array<[string, number]>
}

export interface HiveAccount {
    name: string
    posting: HiveAccountAuthority
    active: HiveAccountAuthority
    owner: HiveAccountAuthority
    reputation: number | string
    [k: string]: any
}

/** hived RPC config — @ecency/sdk uses module-level config, not a client instance. */
hiveTxConfig.nodes = [
    config.get('rpc_node') as string,
    'https://api.deathwing.me',
    'https://api.openhive.network',
    'https://rpc.mahdiyari.info',
    'https://api.syncad.com',
    'https://techcoderx.com',
    'https://hiveapi.actifit.io',
    'https://api.c0ff33a.uk',
]
// Per-request timeout. dhive's effective first-try timeout was ~500ms (hardcoded
// in client.js fetchTimeout), which caused frequent spurious failovers on slow
// nodes. @ecency/sdk honors this value directly on the actual fetch.
// Keep this generous enough to tolerate a slow-but-alive node.
hiveTxConfig.timeout = 3000
// Retry budget: default is 8, meaning up to 9 attempts per call. That
// multiplies against `timeout` for a worst-case wall clock of ~27s on total
// RPC outage — unacceptable for request-path operations (avatar/cover/upload
// auth). Cap at 2 retries = 3 attempts = ~9s worst case.
hiveTxConfig.retry = 2

/**
 * Mockable RPC wrapper. Tests monkey-patch `rpc.call` to return fixtures.
 * Must be a plain object property (not a frozen export) so reassignment works.
 */
export const rpc = {
    call: async <T = any>(method: string, params?: any[] | object): Promise<T> => {
        return callRPC<T>(method, params)
    },
}

/** Try to get a value from Redis shared cache. */
export async function redisGet(key: string): Promise<any | undefined> {
    if (!redisClient) return undefined
    if (redisReady) await redisReady
    if (!redisClient.isReady) return undefined
    try {
        const val = await redisClient.get(key)
        return val ? JSON.parse(val) : undefined
    } catch { return undefined }
}

/** Set a value in Redis shared cache with TTL in seconds. */
export async function redisSet(key: string, value: any, ttl: number): Promise<void> {
    if (!redisClient) return
    if (redisReady) await redisReady
    if (!redisClient.isReady) return
    try {
        await redisClient.setEx(key, ttl, JSON.stringify(value))
    } catch { /* best effort */ }
}

/** Delete a value from Redis shared cache. */
export async function redisDel(key: string): Promise<void> {
    if (!redisClient) return
    if (redisReady) await redisReady
    if (!redisClient.isReady) return
    try {
        await redisClient.del(key)
    } catch { /* best effort */ }
}

/** Get account with full authority data (for signature verification) */
export const getAccount = async (user: string, isCached= true): Promise<HiveAccount[]> => {
    const cacheKey = `profile:account:${user}`
    if (isCached) {
        const cached = await redisGet(cacheKey)
        if (cached !== undefined) {
            return (cached === null ? [] : cached) as HiveAccount[]
        }
    }
    if (user.length > 16) return [] as HiveAccount[]
    try {
        const account = await rpc.call<HiveAccount[]>('condenser_api.get_accounts', [[user]])
        await redisSet(cacheKey, account, 300)
        return account || []
    } catch (e) {
        logger.error({ err: e, user }, 'Unable to load account from hived')
        await redisSet(cacheKey, null, 30)
        return [] as HiveAccount[]
    }
}

export interface HiveProfile {
    name: string
    active: string
    created: string
    id: number
    post_count: number
    reputation: number
    blacklists: string[]
    stats: { followers: number, following: number, rank: number }
    metadata: { profile: {
        name?: string
        about?: string
        profile_image?: string
        cover_image?: string
        website?: string
        location?: string
    }}
}

/**
 * The image URL the avatar and cover handlers serve for a profile field, or ''
 * for the default. Same test as theirs, so the record matches what was served.
 */
export const servedImageUrl = (v: unknown): string =>
    typeof v === 'string' && v.startsWith('http') ? v : ''

const isHttpUrl = (v: unknown): v is string =>
    typeof v === 'string' &&
    (v.startsWith('http://') || v.startsWith('https://')) &&
    v.includes('.') // require a host (domain/IP) — rejects pathological 'https://'

/** Parse a `*_json_metadata` string and return its `.profile` object, or undefined. */
function parseProfile(raw: unknown): Record<string, any> | undefined {
    if (typeof raw !== 'string' || raw.length === 0) return undefined
    try {
        const obj = JSON.parse(raw)
        const prof = obj && obj.profile
        return prof && typeof prof === 'object' ? prof : undefined
    } catch { return undefined }
}

/**
 * Field-level legacy image lookup: posting_json_metadata.profile.<field> dominates,
 * else fall back to json_metadata.profile.<field>. Returns the value only when it is
 * an http(s) URL.
 *
 * Needed because `bridge.get_profile` (PostgREST hivemind) reads ONLY
 * posting_json_metadata and no longer falls back to the legacy json_metadata when
 * posting_json_metadata is a non-empty object without a usable `profile` image
 * (older hivemind's get_db_profile did). Avatars/covers stored only in json_metadata
 * therefore come back empty from bridge; we recover them from the raw account here.
 */
function legacyProfileImage(
    account: HiveAccount | undefined,
    field: 'profile_image' | 'cover_image',
): string | undefined {
    if (!account) return undefined
    const posting = parseProfile(account.posting_json_metadata)
    if (posting && isHttpUrl(posting[field])) return posting[field]
    const legacy = parseProfile(account.json_metadata)
    if (legacy && isHttpUrl(legacy[field])) return legacy[field]
    return undefined
}

/**
 * The images an account resolves to, by the same rule as the bridge lookup plus
 * its legacy fallback in loadProfile: the posting profile, and json_metadata
 * only for an image the posting profile lacks; the legacy cover only when the
 * avatar is legacy too. The same rule matters: verifying must not change what
 * is served, or every unverified lookup would differ from the record.
 */
function imagesFromAccount(account: HiveAccount): { avatar: string, cover: string } {
    const posting = parseProfile(account.posting_json_metadata) || {}
    const legacy = parseProfile(account.json_metadata) || {}
    const postingAvatar = isHttpUrl(posting.profile_image) ? posting.profile_image : ''
    const avatar = postingAvatar || (isHttpUrl(legacy.profile_image) ? legacy.profile_image : '')
    const cover = isHttpUrl(posting.cover_image) ? posting.cover_image
        : !postingAvatar && isHttpUrl(legacy.cover_image) ? legacy.cover_image : ''
    return { avatar, cover }
}

/**
 * Whether a bridge profile's images differ from the record of what was served.
 * An unreadable record counts as unchanged here: on the request path a Redis
 * outage must not double the RPCs, and the record could not be written anyway.
 * The watcher verifies regardless.
 */
async function differsFromRecord(user: string, p: Record<string, any>): Promise<boolean> {
    try {
        const record = await imageRecord.get(user)
        if (!record) return false
        return record.avatar !== servedImageUrl(p.profile_image) || record.cover !== servedImageUrl(p.cover_image)
    } catch {
        return false
    }
}

/** Get account profile (simplified data for avatar/cover, no JSON parsing needed) */
export const getProfile = async (user: string, isCached= true): Promise<HiveProfile | undefined> => {
    const cacheKey = `profile:hive:${user}`
    if (isCached) {
        const cached = await redisGet(cacheKey)
        if (cached !== undefined) {
            // null = negative cache (RPC failed), return undefined to trigger fallback
            return cached === null ? undefined : cached as HiveProfile
        }
    }
    const { profile, complete } = await loadProfile(user, isCached, false)
    if (profile && complete) {
        noteProfileImages(user, profile).catch((err) => logger.error({ err, user }, 'profile image check failed'))
    }
    return profile
}

/**
 * A fresh lookup for the profile watcher. Resolves true once the result was
 * recorded, false when the lookup failed or came back incomplete so the caller
 * should retry. Throws when recording failed, which also means retry.
 */
export async function refreshProfile(user: string): Promise<boolean> {
    const { profile, complete } = await loadProfile(user, false, true)
    if (!profile || !complete) {
        return false
    }
    await noteProfileImages(user, profile, Date.now(), true)
    return true
}

/**
 * Fetch a profile from the chain and cache it. `complete` is false for the
 * short-ttl result of a failed account lookup: its images may be wrong only
 * because that lookup failed, which would read as a change and back again.
 *
 * bridge (hivemind) can trail the chain, and RPC failover can land on a node
 * that trails further. Right after a change that would cache, and record, the
 * old image. So when the images may have changed (`verify`, or they differ from
 * the record) they are taken from hived's account object instead, which is
 * current: posting_json_metadata.profile, then json_metadata.profile.
 */
async function loadProfile(user: string, isCached: boolean, verify: boolean): Promise<{ profile?: HiveProfile, complete: boolean }> {
    if (user.length > 16) return { complete: false }
    const cacheKey = `profile:hive:${user}`
    let profile: HiveProfile | undefined
    let complete = false
    try {
        profile = await rpc.call<HiveProfile>('bridge.get_profile', {account: user})
        if (profile) {
            let ttl = 300
            const p = profile.metadata && profile.metadata.profile
            // Legacy fallback: when bridge returns no avatar, the image may live only in the
            // account's legacy json_metadata (which the PostgREST hivemind ignores). Do ONE
            // extra (cached) account lookup to recover it. We gate strictly on a MISSING
            // AVATAR — deliberately NOT on a missing cover: most accounts have an avatar but
            // no cover, so triggering on cover would fire this second RPC on the hot avatar
            // path for nearly everyone. The cover is still recovered opportunistically from
            // the same lookup, so the common broken case (posting profile-less, both images
            // only in json_metadata) is fully healed; the rare "working posting avatar +
            // legacy-only cover" case intentionally keeps the default cover.
            // Fetched at most once per lookup, shared with the verification below.
            let account: HiveAccount | undefined
            if (p && !isHttpUrl(p.profile_image)) {
                account = (await getAccount(user, isCached && !verify))[0]
                if (account) {
                    const avatar = legacyProfileImage(account, 'profile_image')
                    if (avatar) p.profile_image = avatar
                    if (!isHttpUrl(p.cover_image)) {
                        const cover = legacyProfileImage(account, 'cover_image')
                        if (cover) p.cover_image = cover
                    }
                } else {
                    // bridge said the account exists, so an empty getAccount result means a
                    // transient get_accounts failure — cache briefly so we retry the merge soon.
                    ttl = 30
                }
            }
            if (p && ttl === 300 && (verify || await differsFromRecord(user, p))) {
                // A cached account object can be as stale as bridge, so fetch it fresh
                // unless this lookup already did.
                if (!account || isCached) account = (await getAccount(user, false))[0]
                if (account) {
                    const images = imagesFromAccount(account)
                    p.profile_image = images.avatar
                    p.cover_image = images.cover
                } else {
                    ttl = 30
                }
            }
            await redisSet(cacheKey, profile, ttl)
            complete = ttl === 300
        } else {
            // Null/undefined result — negative cache with short TTL
            await redisSet(cacheKey, null, 30)
        }
    } catch (e: any) {
        logger.error({ err: e, user }, 'Unable to load account profile from hived')
        // Cache the failure for 30s to prevent thundering herd on RPC outages
        await redisSet(cacheKey, null, 30)
    }
    return { profile, complete }
}

/** Redis client — only created in worker processes. */
export let redisClient: ReturnType<typeof createClient> | undefined
export let redisReady: Promise<void> | undefined
if (!isPrimaryOnly && config.has('redis_url') && config.get('redis_url')) {
    const redisOptions: any = {
        url: config.get('redis_url') as string,
    }
    if (config.has('redis_password')) {
        redisOptions.password = config.get('redis_password') as string
    }
    redisClient = createClient(redisOptions)
    redisClient.on('error', (err) => {
        logger.error({ err }, 'Redis client error')
    })
    redisReady = redisClient.connect().then(() => {
        logger.info('Redis connected')
    }).catch((err) => {
        logger.error({ err }, 'Redis initial connection failed, rate limiting will fail until reconnect')
    })
} else if (!isPrimaryOnly) {
    logger.warn('redis not configured, will not rate-limit uploads')
}

/** Sliding-window rate limiter using Redis sorted sets (no legacy mode needed). */
export interface RateLimit {
    remaining: number
    reset: number
    total: number
}

export async function getRatelimit(account: string, max: number, duration: number): Promise<RateLimit> {
    if (!redisClient) {
        throw new Error('Redis not configured')
    }
    if (redisReady) {
        await redisReady
    }
    if (!redisClient.isReady) {
        throw new Error('Redis not connected')
    }
    const key = `limit:${account}`
    const now = Date.now() * 1000 // microseconds
    const start = now - duration * 1000
    const member = `${now}:${Math.random().toString(36).slice(2, 10)}`

    const results = await redisClient.multi()
        .zRemRangeByScore(key, 0, start)
        .zAdd(key, { score: now, value: member })
        .zCard(key)
        .zRange(key, 0, 0)
        .zRange(key, -max, -max)
        .zRemRangeByRank(key, 0, -(max + 1))
        .pExpire(key, duration)
        .exec()

    const count = results[2] as number
    const oldestArr = results[3] as string[]
    const rangeArr = results[4] as string[]
    const oldest = oldestArr.length > 0 ? parseInt(oldestArr[0], 10) : now
    const oldestInRange = rangeArr.length > 0 ? parseInt(rangeArr[0], 10) : NaN
    const resetMicro = (isNaN(oldestInRange) ? oldest : oldestInRange) + duration * 1000

    return {
        remaining: count < max ? max - count : 0,
        reset: Math.floor(resetMicro / 1000000),
        total: max,
    }
}

/** Blob storage — only initialized in worker processes. */

import { S3Client } from '@aws-sdk/client-s3'
import { S3_MAX_ATTEMPTS, s3RequestHandlerOptions, SERVE_READ_TIMEOUT_MS, UPLOAD_WRITE_MAX_ATTEMPTS, UPLOAD_WRITE_REQUEST_TIMEOUT_MS } from './constants'
import { S3BlobStore } from './s3-store'
import { ShardedFsStore } from './sharded-fs-store'

let s3Client: S3Client | undefined
let uploadWriteClient: S3Client | undefined
let originalReadClient: S3Client | undefined
function newS3Client(requestHandler: ReturnType<typeof s3RequestHandlerOptions>, maxAttempts: number): S3Client {
    const rawEndpoint = config.get('S3_ENDPOINT') as string
    const endpoint = rawEndpoint.includes('://') ? rawEndpoint : `https://${rawEndpoint}`
    return new S3Client({
        credentials: {
            accessKeyId: config.get('S3_ACCESS_KEY_ID') as string,
            secretAccessKey: config.get('S3_SECRET_ACCESS_KEY') as string,
        },
        endpoint,
        region: config.get('S3_REGION') as string,
        forcePathStyle: true,
        requestHandler,
        maxAttempts,
    })
}
function loadStore(key: string): AbstractBlobStore {
    const conf = config.get(key) as any
    if (conf.type === 'fs') {
        const fsPath = conf.get('s3_bucket')
        if (!fsPath) { throw new Error(`${key}.s3_bucket path is required for fs store type`) }
        logger.warn('using sharded file store for %s at %s', key, fsPath)
        return new ShardedFsStore(fsPath) as any
    } else if (conf.type === 'memory') {
        logger.warn('using memory store for %s', key)
        const mem = require('abstract-blob-store')()
        // report the size like the fs and S3 stores do: the validator of a stored
        // variant includes it, and hit and miss must agree
        mem.exists = function(opts: any, cb: (err: any, exists?: boolean, size?: number) => void) {
            const k = typeof opts === 'string' ? opts : opts.key
            const data = this.data[k]
            cb(null, !!data, data ? data.length : undefined)
        }
        return mem
    } else if (conf.type === 's3') {
        if (!s3Client) {
            // Floors for a stalled object store; see s3RequestHandlerOptions in
            // constants.ts. The SDK builds its NodeHttpHandler from this object.
            s3Client = newS3Client(s3RequestHandlerOptions(), S3_MAX_ATTEMPTS)
        }
        // GETs of originals wait as long as their signal allows; see SERVE_READ_TIMEOUT_MS
        originalReadClient = originalReadClient || newS3Client(
            s3RequestHandlerOptions({requestTimeout: SERVE_READ_TIMEOUT_MS}), S3_MAX_ATTEMPTS)
        let writeClient: S3Client | undefined
        if (key === 'upload_store') {
            // user uploads get longer PUT floors; see UPLOAD_WRITE_REQUEST_TIMEOUT_MS
            uploadWriteClient = uploadWriteClient || newS3Client(
                s3RequestHandlerOptions({requestTimeout: UPLOAD_WRITE_REQUEST_TIMEOUT_MS}), UPLOAD_WRITE_MAX_ATTEMPTS)
            writeClient = uploadWriteClient
        }
        return new S3BlobStore({
            client: s3Client,
            readClient: originalReadClient,
            writeClient,
            bucket: conf.get('s3_bucket'),
        }) as any
    } else {
        throw new Error(`Invalid storage type: ${ conf.type }`)
    }
}

// Primary process only manages workers — no stores needed
export const uploadStore: AbstractBlobStore = isPrimaryOnly ? undefined! : loadStore('upload_store')
export const proxyStore: AbstractBlobStore = isPrimaryOnly ? undefined! : loadStore('proxy_store')

/**
 * Optional durable archive of originals whose upstream no longer exists.
 *
 * Like the upload store, this is an ORIGIN and not a cache: it is consulted
 * whenever the local original is absent, and cache-bypass flags never skip it,
 * because there is no live origin left to refetch from. Undefined when
 * `retention_store` is not configured, so every read site must null-check.
 */
export const retentionStore: AbstractBlobStore | undefined =
    (isPrimaryOnly || !config.has('retention_store')) ? undefined : loadStore('retention_store')

/**
 * Stores holding irreplaceable originals, which must NEVER be auto-deleted from.
 *
 * The corrupt-content and metadata-failure recovery paths purge the serving
 * store so a bad entry can be refetched. That is safe for a cache, but for these
 * archives a transient or unsupported-format failure would destroy the only
 * surviving copy — there is no upstream left to refetch from.
 */
export function isArchiveStore(store: AbstractBlobStore): boolean {
    return store === uploadStore || (retentionStore !== undefined && store === retentionStore)
}
