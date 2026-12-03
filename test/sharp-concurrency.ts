import 'mocha'
import assert from 'assert'
import {execFileSync} from 'child_process'
import * as path from 'path'

const root = path.resolve(__dirname, '..')

/** Load a module in a fresh process with the image's allocator env and print what it reports. */
function concurrencyIn(script: string): number {
    const out = execFileSync(process.execPath, ['-r', 'ts-node/register', '-e', script], {
        cwd: root,
        encoding: 'utf8',
        env: {...process.env, NODE_ENV: 'test', MALLOC_ARENA_MAX: '2'},
    })
    return Number(out.trim().split('\n').pop())
}

describe('sharp concurrency', function() {
    this.timeout(60 * 1000)

    // The Dockerfile sets MALLOC_ARENA_MAX. From 0.35.3 sharp takes that as the
    // signal to leave its default at one thread per core, where it used to clamp
    // to 1 on glibc. The service pins it itself so a worker never runs more.
    it('sharp alone no longer clamps under MALLOC_ARENA_MAX, so the service must', function() {
        const cores = require('os').availableParallelism()
        if (cores < 2) { this.skip() }
        assert.equal(concurrencyIn("console.log(require('sharp').concurrency())"), cores)
    })

    it('stays at 1 per worker with MALLOC_ARENA_MAX set', function() {
        assert.equal(concurrencyIn("console.log(require('./src/utils').getSharpConcurrency())"), 1)
    })
})
