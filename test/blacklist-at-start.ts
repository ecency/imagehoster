import 'mocha'
import assert from 'assert'
import config from 'config'
import {EventEmitter} from 'events'

describe('block lists at start', function() {
    this.timeout(60000)

    it('asks for every remote list when the service is loaded', async function() {
        const needleModule = require('needle')
        const realGet = needleModule.get
        const asked: string[] = []
        needleModule.get = (url: string, _options: any, done: any) => {
            asked.push(url)
            setImmediate(() => done(null, {complete: true, body: JSON.stringify({images: [], accounts: [], domains: []})}))
            return new EventEmitter()
        }
        // The lists are first asked for while the modules load each other, so load them anew
        const own = Object.keys(require.cache).filter((file) => file.includes('/src/'))
        const saved = own.map((file) => [file, require.cache[file]] as const)
        own.forEach((file) => { delete require.cache[file] })
        try {
            require('./../src/app')
            await new Promise((resolve) => setTimeout(resolve, 200))
        } finally {
            Object.keys(require.cache).filter((file) => file.includes('/src/')).forEach((file) => { delete require.cache[file] })
            saved.forEach(([file, module]) => { require.cache[file] = module })
            needleModule.get = realGet
        }
        assert.deepEqual(asked, ['images_url', 'accounts_url', 'domains_url'].map((name) => config.get(`blacklist.${ name }`)))
    })
})
