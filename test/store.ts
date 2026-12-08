import 'mocha'
import assert from 'assert'

import {uploadStore, proxyStore} from './../src/common'
import {storeExists, storeWrite, readStream} from './../src/utils'

describe('blob store', function() {

    it('should write and read back data', async function() {
        const key = `test-write-${Date.now()}`
        const data = Buffer.from('hello world')
        await storeWrite(uploadStore, key, data)

        const exists = await storeExists(uploadStore, key)
        assert.equal(exists, true)

        const read = await readStream(uploadStore.createReadStream(key))
        assert(Buffer.isBuffer(read))
        assert.equal(read.toString(), 'hello world')
    })

    it('should report non-existent keys', async function() {
        const exists = await storeExists(uploadStore, `nonexistent-${Date.now()}`)
        assert.equal(exists, false)
    })

    it('should write string data', async function() {
        const key = `test-string-${Date.now()}`
        await storeWrite(proxyStore, key, 'string data')

        const read = await readStream(proxyStore.createReadStream(key))
        assert.equal(read.toString(), 'string data')
    })

    it('should write binary data correctly', async function() {
        const key = `test-binary-${Date.now()}`
        const data = Buffer.alloc(1024)
        for (let i = 0; i < data.length; i++) {
            data[i] = i % 256
        }
        await storeWrite(uploadStore, key, data)

        const read = await readStream(uploadStore.createReadStream(key))
        assert(data.equals(read), 'binary data should roundtrip exactly')
    })

    it('should overwrite existing key', async function() {
        const key = `test-overwrite-${Date.now()}`
        await storeWrite(uploadStore, key, Buffer.from('first'))
        await storeWrite(uploadStore, key, Buffer.from('second'))

        const read = await readStream(uploadStore.createReadStream(key))
        assert.equal(read.toString(), 'second')
    })

    it('should work with proxy store independently', async function() {
        const key = `test-proxy-${Date.now()}`
        const data = Buffer.from('proxy data')
        await storeWrite(proxyStore, key, data)

        // Should exist in proxy store
        assert.equal(await storeExists(proxyStore, key), true)
        // Should NOT exist in upload store
        assert.equal(await storeExists(uploadStore, key), false)
    })
})

describe('sharded fs store', function() {
    const fs = require('fs') as typeof import('fs')
    const os = require('os') as typeof import('os')
    const pathMod = require('path') as typeof import('path')
    const {ShardedFsStore} = require('./../src/sharded-fs-store')

    it('replaces a stored blob atomically, so a reader never sees it emptied or half written', async function() {
        const root = fs.mkdtempSync(pathMod.join(os.tmpdir(), 'sharded-'))
        const store = new ShardedFsStore(root)
        const key = 'Uatomic_Fit_AVIF_90'
        const before = Buffer.alloc(64 * 1024, 1)
        try {
            await store.putBuffer(key, before)
            const file = fs.readdirSync(root, {recursive: true} as any).map(String).find((f: string) => f.endsWith(key))
            assert(file, 'stored')
            // a read that opened the blob before it was replaced
            const fd = fs.openSync(pathMod.join(root, file!), 'r')
            try {
                await store.putBuffer(key, Buffer.alloc(32 * 1024, 2))
                const seen = Buffer.alloc(before.length)
                const n = fs.readSync(fd, seen, 0, seen.length, 0)
                assert.equal(n, before.length, 'the open reader still has every byte it started with')
                assert(seen.equals(before), 'and they are the old blob, not a mix')
            } finally {
                fs.closeSync(fd)
            }
            assert((await readStream(store.createReadStream(key))).equals(Buffer.alloc(32 * 1024, 2)), 'new readers get the new blob')
            const left = fs.readdirSync(root, {recursive: true} as any).map(String).filter((f: string) => !f.endsWith(key) && fs.statSync(pathMod.join(root, f)).isFile())
            assert.deepEqual(left, [], 'no temporary file is left behind')
        } finally {
            fs.rmSync(root, {recursive: true, force: true})
        }
    })

    it('replaces a blob only while it still holds the expected bytes', async function() {
        const root = fs.mkdtempSync(pathMod.join(os.tmpdir(), 'sharded-'))
        const store = new ShardedFsStore(root)
        const key = 'Ucas_Fit_AVIF_90'
        const read = async () => readStream(store.createReadStream(key))
        try {
            await store.putBuffer(key, Buffer.from('old'))
            assert.equal(await store.replaceIfUnchanged(key, Buffer.from('other'), Buffer.from('repair')), false)
            assert.equal((await read()).toString(), 'old', 'a key holding anything else is left alone')
            assert.equal(await store.replaceIfUnchanged(key, Buffer.from('old'), Buffer.from('repair')), true)
            assert.equal((await read()).toString(), 'repair')
            await new Promise<void>((resolve, reject) => store.remove(key, (err: any) => (err ? reject(err) : resolve())))
            assert.equal(await store.replaceIfUnchanged(key, Buffer.from('repair'), Buffer.from('again')), false)
            const exists = await new Promise<boolean>((resolve) => store.exists(key, (_e: any, ok: boolean) => resolve(ok)))
            assert.equal(exists, false, 'a removed key is not brought back')
            assert.deepEqual(fs.readdirSync(store.tmpDir), [], 'no temporary file is left behind')
        } finally {
            fs.rmSync(root, {recursive: true, force: true})
        }
    })

    it('writes temporary files outside the shards and sweeps stale ones at start', async function() {
        const root = fs.mkdtempSync(pathMod.join(os.tmpdir(), 'sharded-'))
        try {
            const first = new ShardedFsStore(root)
            await first.putBuffer('Utmpdir_Fit_AVIF_90', Buffer.from('x'))
            assert.equal(pathMod.dirname(first.tmpDir), root)
            // left by a worker killed mid-write: one old, one still being written
            const stale = pathMod.join(first.tmpDir, 'Ustale.1.1.a.tmp')
            const live = pathMod.join(first.tmpDir, 'Ulive.1.1.b.tmp')
            fs.writeFileSync(stale, 'partial')
            fs.writeFileSync(live, 'partial')
            const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
            fs.utimesSync(stale, old, old)
            assert.equal(await first.sweepTmp(), 1)
            assert.equal(fs.existsSync(stale), false, 'a stale temp file is removed')
            assert.equal(fs.existsSync(live), true, 'one that may still be written is kept')
        } finally {
            fs.rmSync(root, {recursive: true, force: true})
        }
    })
})
