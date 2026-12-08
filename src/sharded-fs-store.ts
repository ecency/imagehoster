/**
 * Sharded filesystem blob store.
 *
 * Distributes files into subdirectories based on the first 6 characters
 * of the key (e.g. 'U5dqrE'). Proxy keys share a common 'U5d' prefix
 * so only characters 4-6 provide entropy — 6 chars gives ~3,364 buckets.
 *
 * Backwards-compatible: reads check 6-char shard first, then flat path.
 * When a flat file is found, it is migrated to the shard via link() + unlink().
 */

import * as fs from 'fs'
import * as path from 'path'
import { Readable } from 'stream'

import { logger } from './logger'

const SHARD_LEN = 6

/**
 * Blobs are written here first and renamed into their shard. Inside the root, so
 * the rename stays on one filesystem; dot-named, so no shard walk lists it. A
 * worker killed mid-write leaves its temp file here, never beside a key, and a
 * store sweeps files older than STALE_TMP_MS when it starts and every
 * STALE_TMP_MS after.
 */
const TMP_DIR = '.tmp'
export const STALE_TMP_MS = 60 * 60 * 1000

function shardDir(key: string): string {
    if (key.length >= SHARD_LEN) {
        return key.slice(0, SHARD_LEN)
    }
    return '_misc'
}

function shardedPath(root: string, key: string): string {
    return path.join(root, shardDir(key), key)
}

function flatPath(root: string, key: string): string {
    return path.join(root, key)
}

async function sweepTmpDir(tmpDir: string, maxAgeMs: number): Promise<number> {
    let names: string[]
    try {
        names = await fs.promises.readdir(tmpDir)
    } catch (err: any) {
        if (err && err.code === 'ENOENT') return 0
        throw err
    }
    const cutoff = Date.now() - maxAgeMs
    let removed = 0
    for (const name of names) {
        const file = path.join(tmpDir, name)
        try {
            const stat = await fs.promises.stat(file)
            if (stat.mtimeMs < cutoff) {
                await fs.promises.unlink(file)
                removed++
            }
        } catch (_e) { /* taken by its writer or another sweep */ }
    }
    return removed
}

const sweptDirs = new Set<string>()
let sweepTimer: NodeJS.Timeout | undefined

function sweepLogged(tmpDir: string) {
    return sweepTmpDir(tmpDir, STALE_TMP_MS).then((n) => {
        if (n > 0) { logger.info({ removed: n, tmpDir }, 'removed stale temp files from the file store') }
    }, (err) => logger.warn({ err, tmpDir }, 'file store temp sweep failed'))
}

export class ShardedFsStore {
    readonly path: string
    readonly tmpDir: string
    private ensuredDirs = new Set<string>()

    constructor(rootPath: string) {
        this.path = rootPath
        this.tmpDir = path.join(rootPath, TMP_DIR)
        void sweepLogged(this.tmpDir)
        // and on, for a file a worker left after this one started: one timer for
        // every store root, holding paths, never store instances
        sweptDirs.add(this.tmpDir)
        if (!sweepTimer) {
            sweepTimer = setInterval(() => { for (const dir of sweptDirs) { void sweepLogged(dir) } }, STALE_TMP_MS)
            sweepTimer.unref()
        }
    }

    /** Removes temp files older than [maxAgeMs], left by writes that never finished. */
    sweepTmp(maxAgeMs: number = STALE_TMP_MS): Promise<number> {
        return sweepTmpDir(this.tmpDir, maxAgeMs)
    }

    private async writeTmp(key: string, data: Buffer): Promise<string> {
        if (!this.ensuredDirs.has(this.tmpDir)) {
            await fs.promises.mkdir(this.tmpDir, { recursive: true })
            this.ensuredDirs.add(this.tmpDir)
        }
        const tmp = path.join(this.tmpDir, `${ key }.${ process.pid }.${ Date.now() }.${ Math.random().toString(36).slice(2) }.tmp`)
        try {
            await fs.promises.writeFile(tmp, data)
        } catch (err) {
            await fs.promises.unlink(tmp).catch(() => undefined)
            throw err
        }
        return tmp
    }

    private ensureDir(dirPath: string, cb: (err?: any) => void) {
        if (this.ensuredDirs.has(dirPath)) {
            return cb()
        }
        fs.mkdir(dirPath, { recursive: true }, (err) => {
            if (err && err.code !== 'EEXIST') return cb(err)
            this.ensuredDirs.add(dirPath)
            cb()
        })
    }

    private migrateToShard(key: string, oldPath: string, newPath: string) {
        const dir = path.dirname(newPath)
        this.ensureDir(dir, (err) => {
            if (err) return
            fs.link(oldPath, newPath, (linkErr) => {
                if (linkErr && linkErr.code !== 'EEXIST' && linkErr.code !== 'ENOENT') {
                    logger.warn({ err: linkErr, key }, 'shard migration link failed')
                    return
                }
                fs.unlink(oldPath, () => {})
            })
        })
    }

    createReadStream(opts: any): Readable {
        const key = typeof opts === 'string' ? opts : opts.key
        const sPath = shardedPath(this.path, key)

        try {
            fs.accessSync(sPath, fs.constants.R_OK)
            return fs.createReadStream(sPath)
        } catch (_e) {
            // not in its shard yet: read the flat path below
        }

        // Fall back to flat path — migrate in background
        const fPath = flatPath(this.path, key)
        const stream = fs.createReadStream(fPath)
        stream.once('open', () => {
            this.migrateToShard(key, fPath, sPath)
        })
        return stream
    }

    createWriteStream(opts: any, done?: (error: any, metadata?: any) => void) {
        const key = typeof opts === 'string' ? opts : opts.key
        const sPath = shardedPath(this.path, key)
        const dir = path.dirname(sPath)

        const { PassThrough } = require('stream')
        const proxy = new PassThrough()

        this.ensureDir(dir, (err) => {
            if (err) {
                if (done) done(err)
                else proxy.destroy(err)
                return
            }
            const ws = fs.createWriteStream(sPath)
            proxy.pipe(ws)
            ws.on('finish', () => { if (done) done(null, { key }) })
            ws.on('error', (writeErr) => { if (done) done(writeErr); else proxy.destroy(writeErr) })
        })

        return proxy
    }

    async putBuffer(key: string, data: Buffer): Promise<void> {
        const sPath = shardedPath(this.path, key)
        const dir = path.dirname(sPath)
        await fs.promises.mkdir(dir, { recursive: true })
        this.ensuredDirs.add(dir)
        // Written aside and renamed over the key: rename is atomic, so a read
        // already open keeps the old blob and a new one gets the whole new blob.
        // writeFile in place empties the file first, and a concurrent hit could
        // serve (and a CDN keep for a year) an empty or half-written image.
        const tmp = await this.writeTmp(key, data)
        try {
            await fs.promises.rename(tmp, sPath)
        } catch (err) {
            await fs.promises.unlink(tmp).catch(() => undefined)
            throw err
        }
    }

    /**
     * Replaces [key] with [data] only while it holds [expected]: false, and
     * nothing written, when the key is gone or holds anything else. The new blob
     * is written first, so the compare and the rename are back to back; a write
     * landing between those two calls is the one race left open.
     */
    async replaceIfUnchanged(key: string, expected: Buffer, data: Buffer): Promise<boolean> {
        const sPath = shardedPath(this.path, key)
        const tmp = await this.writeTmp(key, data)
        let renamed = false
        try {
            let current: Buffer
            try {
                // a blob of another size is another blob: never read it into memory
                if ((await fs.promises.stat(sPath)).size !== expected.length) return false
                current = await fs.promises.readFile(sPath)
            } catch (err: any) {
                if (err && err.code === 'ENOENT') return false
                throw err
            }
            if (!current.equals(expected)) return false
            await fs.promises.rename(tmp, sPath)
            renamed = true
            return true
        } finally {
            if (!renamed) await fs.promises.unlink(tmp).catch(() => undefined)
        }
    }

    /** Reports the size as a third argument: the validator of a stored variant includes it. */
    exists(opts: any, done: (error: any, exists?: boolean, size?: number) => void) {
        const key = typeof opts === 'string' ? opts : opts.key
        const sPath = shardedPath(this.path, key)

        fs.stat(sPath, (err, stat) => {
            if (!err && stat) return done(null, true, stat.size)
            // Check flat path
            fs.stat(flatPath(this.path, key), (err2, stat2) => {
                if (err2 && err2.code !== 'ENOENT') return done(err2)
                done(null, !!stat2, stat2 ? stat2.size : undefined)
            })
        })
    }

    remove(opts: any, done: (error: any) => void) {
        const key = typeof opts === 'string' ? opts : opts.key
        const sPath = shardedPath(this.path, key)

        fs.unlink(sPath, (err) => {
            fs.unlink(flatPath(this.path, key), (err2) => {
                if (!err || !err2) return done(null)
                if (err2.code !== 'ENOENT') return done(err2)
                if (err.code !== 'ENOENT') return done(err)
                done(null)
            })
        })
    }

    async removeByPrefix(prefix: string): Promise<number> {
        let count = 0

        count += await this.removePrefixInDir(this.path, prefix)

        if (prefix.length >= SHARD_LEN) {
            count += await this.removePrefixInDir(path.join(this.path, shardDir(prefix)), prefix)
        } else {
            count += await this.removePrefixInAllShards(prefix)
        }

        return count
    }

    private async removePrefixInDir(dirPath: string, prefix: string): Promise<number> {
        let dir
        try {
            dir = await fs.promises.opendir(dirPath)
        } catch (err: any) {
            if (err && err.code === 'ENOENT') return 0
            throw err
        }
        let count = 0
        for await (const entry of dir) {
            if (entry.isFile() && entry.name.startsWith(prefix)) {
                try {
                    await fs.promises.unlink(path.join(dirPath, entry.name))
                    count++
                } catch (err) {
                    logger.error({ err, key: entry.name }, 'failed to remove key during prefix deletion')
                }
            }
        }
        return count
    }

    private async removePrefixInAllShards(prefix: string): Promise<number> {
        let count = 0
        let rootDir
        try {
            rootDir = await fs.promises.opendir(this.path)
        } catch (err: any) {
            if (err && err.code === 'ENOENT') return 0
            throw err
        }
        for await (const entry of rootDir) {
            if (entry.isDirectory() && !entry.name.startsWith('.')) {
                const shardPath = path.join(this.path, entry.name)
                count += await this.removePrefixInDir(shardPath, prefix)
            }
        }
        return count
    }
}
