import 'mocha'
import assert from 'assert'
import * as fs from 'fs'
import * as path from 'path'
import sharp from 'sharp'

import {buildSharpPipeline} from './../src/utils'

// Browsers render a truncated or damaged image as far as its data goes, and so
// does the proxy: the pipeline reads with sharp's most lenient failOn setting.
// sharp 0.35 dropped the old `failOnError` option without an error, which would
// have quietly made every damaged source a failed render.
describe('lenient decode', function() {
    it('renders a truncated JPEG instead of failing', async function() {
        const jpeg = await sharp({create: {width: 400, height: 300, channels: 3, background: '#4a7'}})
            .jpeg({quality: 90}).toBuffer()
        const truncated = jpeg.subarray(0, Math.floor(jpeg.length * 0.6))
        const out = await buildSharpPipeline(truncated).resize(64).png().toBuffer({resolveWithObject: true})
        assert.equal(out.info.width, 64)
    })

    it('renders a truncated real-world JPEG instead of failing', async function() {
        this.timeout(20000)
        const jpeg = fs.readFileSync(path.resolve(__dirname, 'test.jpg'))
        const truncated = jpeg.subarray(0, Math.floor(jpeg.length * 0.6))
        const out = await buildSharpPipeline(truncated).resize(64).png().toBuffer({resolveWithObject: true})
        assert.equal(out.info.width, 64)
    })
})
