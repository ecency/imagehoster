import 'mocha'
import assert from 'assert'
import config from 'config'
import {PrivateKey} from '@ecency/sdk/hive'
import sharp from 'sharp'
import {gzipSync} from 'zlib'

import {rpc} from './../src/common'
import {cdnSettings} from './../src/utils'

export const testKeys = {
    foo: PrivateKey.fromSeed('foo'),
    bar: PrivateKey.fromSeed('bar'),
    // The app account's own posting key, as it would appear on chain.
    app: PrivateKey.fromSeed('app'),
    // The app account's ACTIVE key, distinct from its posting key, so tests can
    // tell the two authority levels apart.
    appActive: PrivateKey.fromSeed('app-active'),
    // A key nobody's posting/active authority accepts.
    stranger: PrivateKey.fromSeed('stranger'),
    // The key in upload_limits.app_posting_wif. Distinct from the ecency.app
    // on-chain keys above, modelling a rotated app key.
    appConfigured: PrivateKey.fromSeed('app-configured'),
}

/** Matches upload_limits.app_account in config/default.toml. */
export const APP_ACCOUNT = 'ecency.app'

export const mockAccounts: any = {
    legacycover: {
        name: 'legacycover',
        posting_json_metadata: '{"profile":{"profile_image":"https://example.com/posting-avatar.jpg"}}',
        json_metadata: '{"profile":{"cover_image":"https://example.com/legacy-cover.jpg"}}',
    },
    foo: {
        name: 'foo',
        reputation: '10525900772718',
        // Same images as the bridge profile, which the profile watcher confirms against.
        posting_json_metadata: '{"profile":{"profile_image":"https://example.com/avatar.jpg","cover_image":"https://example.com/cover.jpg"}}',
        posting: {
            weight_threshold: 1,
            account_auths: [],
            key_auths: [[testKeys.foo.createPublic().toString(), 1]]
        },
        active: {
            weight_threshold: 1,
            account_auths: [],
            key_auths: [[testKeys.foo.createPublic().toString(), 1]]
        }
    },
    bar: {
        name: 'bar',
        reputation: '10525900772718',
        posting: {
            weight_threshold: 1,
            account_auths: [],
            key_auths: [[testKeys.bar.createPublic().toString(), 1]]
        },
        active: {
            weight_threshold: 1,
            account_auths: [],
            key_auths: [[testKeys.foo.createPublic().toString(), 1]]
        }
    },
    // The app account itself, so a delegated token can be verified against the
    // delegate's real on-chain keys rather than trusted on delegation alone.
    'ecency.app': {
        name: 'ecency.app',
        reputation: '10525900772718',
        posting: {
            weight_threshold: 1,
            account_auths: [],
            key_auths: [[testKeys.app.createPublic().toString(), 1]]
        },
        active: {
            weight_threshold: 1,
            account_auths: [],
            key_auths: [[testKeys.appActive.createPublic().toString(), 1]]
        }
    },
    // Delegated ACTIVE authority to the app but not posting. The app's weaker
    // posting key must not satisfy that delegation.
    hsactiveonly: {
        name: 'hsactiveonly',
        reputation: '10525900772718',
        posting: {
            weight_threshold: 1,
            account_auths: [],
            key_auths: [[testKeys.bar.createPublic().toString(), 1]]
        },
        active: {
            weight_threshold: 1,
            account_auths: [['ecency.app', 1]],
            key_auths: [[testKeys.bar.createPublic().toString(), 1]]
        }
    },
    // Has delegated posting authority to the app account, which is the shape that
    // used to authenticate on delegation alone with no signature check at all.
    hsdelegator: {
        name: 'hsdelegator',
        reputation: '10525900772718',
        posting: {
            weight_threshold: 1,
            account_auths: [['ecency.app', 1]],
            key_auths: [[testKeys.bar.createPublic().toString(), 1]]
        },
        active: {
            weight_threshold: 1,
            account_auths: [],
            key_auths: [[testKeys.bar.createPublic().toString(), 1]]
        }
    },
    // No delegation, so an app-signed token must not be accepted for it.
    hsplain: {
        name: 'hsplain',
        reputation: '10525900772718',
        posting: {
            weight_threshold: 1,
            account_auths: [],
            key_auths: [[testKeys.bar.createPublic().toString(), 1]]
        },
        active: {
            weight_threshold: 1,
            account_auths: [],
            key_auths: [[testKeys.bar.createPublic().toString(), 1]]
        }
    },
    // The signing key exists only under owner, which must never authorise an upload.
    hsowneronly: {
        name: 'hsowneronly',
        reputation: '10525900772718',
        posting: {
            weight_threshold: 1,
            account_auths: [],
            key_auths: [[testKeys.foo.createPublic().toString(), 1]]
        },
        active: {
            weight_threshold: 1,
            account_auths: [],
            key_auths: [[testKeys.foo.createPublic().toString(), 1]]
        },
        owner: {
            weight_threshold: 1,
            account_auths: [],
            key_auths: [[testKeys.bar.createPublic().toString(), 1]]
        }
    },
    // The signing key's weight (1) is below the threshold (2), so it is a
    // multisig participant and cannot authorise on its own.
    hslowweight: {
        name: 'hslowweight',
        reputation: '10525900772718',
        posting: {
            weight_threshold: 2,
            account_auths: [],
            key_auths: [[testKeys.bar.createPublic().toString(), 1]]
        },
        active: {
            weight_threshold: 2,
            account_auths: [],
            key_auths: [[testKeys.bar.createPublic().toString(), 1]]
        }
    },
    // Avatar only in legacy json_metadata; posting_json_metadata is a non-`profile`
    // object (so bridge.get_profile returns an empty avatar). Recoverable via fallback.
    legacyonly: {
        name: 'legacyonly',
        active: '2024-01-01T00:00:00',
        posting_json_metadata: '{"combflow":{"voteFloor":50}}',
        json_metadata: '{"profile":{"profile_image":"https://cdn.steemitimages.com/legacy/Kozmos.jpg","cover_image":"https://cdn.steemitimages.com/legacy/cover.jpg","location":"Tirana"}}',
    },
    // posting_json_metadata.profile exists with a cover but NO avatar; avatar lives in
    // json_metadata. Field-level fallback must keep the posting cover and recover the
    // json_metadata avatar.
    splitprofile: {
        name: 'splitprofile',
        active: '2024-01-01T00:00:00',
        posting_json_metadata: '{"profile":{"cover_image":"https://files.peakd.com/posting/cover.jpg","version":2}}',
        json_metadata: '{"profile":{"profile_image":"https://files.steempeak.com/legacy/avatar.jpg"}}',
    },
    // Avatar wiped from BOTH fields (pin-clobber). Nothing to recover.
    noavatar: {
        name: 'noavatar',
        active: '2024-01-01T00:00:00',
        posting_json_metadata: '{"profile":{"pinned":"some-permlink","version":2}}',
        json_metadata: '',
    }
}

/**
 * `.invalid` is reserved by RFC 2606 and guaranteed never to resolve, so these
 * fetches fail immediately and the whole mirror chain ends in the default image.
 * Deterministic without depending on a remote host 404ing, and with no port to
 * collide with a listener that happens to exist on the machine running the tests.
 */
/**
 * A profile whose images genuinely load. Tests point it at a local image server
 * once they know its port; the RPC mock reads mockProfiles at call time.
 */
export function pointHealthyProfileAt(baseUrl: string) {
    mockProfiles.healthy.metadata.profile.profile_image = `${ baseUrl }/healthy-avatar.jpg`
    mockProfiles.healthy.metadata.profile.cover_image = `${ baseUrl }/healthy-cover.jpg`
}

/** The URLs purged at the CDN while `during` runs. */
export async function purgedDuring(during: () => Promise<unknown>): Promise<string[]> {
    const origSettings = cdnSettings.get
    const origFetch = globalThis.fetch
    const purged: string[] = []
    cdnSettings.get = () => ({ token: 't', zone: 'z' })
    globalThis.fetch = (async (_url: any, init: any) => {
        purged.push(...JSON.parse(init.body).files)
        return { ok: true, status: 200, json: async () => ({ success: true }) } as any
    }) as any
    try {
        await during()
    } finally {
        cdnSettings.get = origSettings
        globalThis.fetch = origFetch
    }
    return purged
}

/** Every copy that the CDN keeps of these paths, sorted: on each host, untagged and for each format. */
export function cdnCopiesOf(paths: string[]): string[] {
    return [config.get<string>('service_url'), 'https://images.ecency.com'].flatMap((origin) => paths.flatMap((path) =>
        ['', '?&_acc=avif420', '?&_acc=webp', '?&_acc=0'].map((tag) => `${origin}${path}${tag}`))).sort()
}

/** An image above max_image_size that is small on the wire. */
export async function largeImage(): Promise<Buffer> {
    const png = await sharp({ create: { width: 3000, height: 2500, channels: 3, background: 'red' } })
        .png({ compressionLevel: 0 }).toBuffer()
    assert(png.length > config.get<number>('max_image_size'), 'the fixture must be above the limit')
    return gzipSync(png)
}

export const BROKEN_AVATAR_URL = 'http://no-such-host.invalid/missing-avatar.jpg'
export const BROKEN_COVER_URL = 'http://no-such-host.invalid/missing-cover.jpg'

export const mockProfiles: any = {
    healthy: {
        name: 'healthy',
        active: '2024-01-01T00:00:00',
        created: '2016-01-01T00:00:00',
        id: 42,
        post_count: 10,
        reputation: 60,
        blacklists: [],
        stats: { followers: 1, following: 1, rank: 0 },
        metadata: {
            profile: {
                name: 'Healthy User',
                // overwritten by pointHealthyProfileAt() before use
                profile_image: 'http://127.0.0.1:1/healthy-avatar.jpg',
                cover_image: 'http://127.0.0.1:1/healthy-cover.jpg',
            }
        }
    },
    foo: {
        name: 'foo',
        active: '2024-01-01T00:00:00',
        created: '2016-01-01T00:00:00',
        id: 1,
        post_count: 100,
        reputation: 65,
        blacklists: [],
        stats: { followers: 100, following: 50, rank: 0 },
        metadata: {
            profile: {
                name: 'Foo User',
                about: 'Test account',
                profile_image: 'https://example.com/avatar.jpg',
                cover_image: 'https://example.com/cover.jpg',
            }
        }
    },
    bar: {
        name: 'bar',
        active: '2024-01-01T00:00:00',
        created: '2016-01-01T00:00:00',
        id: 2,
        post_count: 50,
        reputation: 25,
        blacklists: [],
        stats: { followers: 10, following: 5, rank: 0 },
        metadata: {
            profile: {
                name: 'Bar User',
                profile_image: 'https://example.com/bar-avatar.jpg',
            }
        }
    },
    hsdelegator: {
        name: 'hsdelegator', active: '2024-01-01T00:00:00', created: '2016-01-01T00:00:00',
        id: 20, post_count: 10, reputation: 50, blacklists: [],
        stats: { followers: 1, following: 1, rank: 0 },
        metadata: { profile: { name: 'HS Delegator' } }
    },
    hsplain: {
        name: 'hsplain', active: '2024-01-01T00:00:00', created: '2016-01-01T00:00:00',
        id: 21, post_count: 10, reputation: 50, blacklists: [],
        stats: { followers: 1, following: 1, rank: 0 },
        metadata: { profile: { name: 'HS Plain' } }
    },
    hsactiveonly: {
        name: 'hsactiveonly', active: '2024-01-01T00:00:00', created: '2016-01-01T00:00:00',
        id: 22, post_count: 10, reputation: 50, blacklists: [],
        stats: { followers: 1, following: 1, rank: 0 },
        metadata: { profile: { name: 'HS Active Only' } }
    },
    // bridge returns an empty avatar/cover — these live only in legacy json_metadata.
    legacyonly: {
        name: 'legacyonly',
        active: '2024-01-01T00:00:00',
        created: '2016-01-01T00:00:00',
        id: 3,
        post_count: 10,
        reputation: 40,
        blacklists: [],
        stats: { followers: 5, following: 5, rank: 0 },
        metadata: { profile: { name: '', profile_image: '', cover_image: '' } }
    },
    // bridge surfaces the posting cover but no avatar.
    splitprofile: {
        name: 'splitprofile',
        active: '2024-01-01T00:00:00',
        created: '2016-01-01T00:00:00',
        id: 4,
        post_count: 10,
        reputation: 40,
        blacklists: [],
        stats: { followers: 5, following: 5, rank: 0 },
        metadata: { profile: { name: 'Split', profile_image: '', cover_image: 'https://files.peakd.com/posting/cover.jpg' } }
    },
    // bridge empty and nothing recoverable on chain.
    noavatar: {
        name: 'noavatar',
        active: '2024-01-01T00:00:00',
        created: '2016-01-01T00:00:00',
        id: 5,
        post_count: 10,
        reputation: 40,
        blacklists: [],
        stats: { followers: 5, following: 5, rank: 0 },
        metadata: { profile: { name: '', profile_image: '', cover_image: '' } }
    },
    // Avatar and cover both point at an unreachable host, so every fetch ends in
    // the default image. Used to prove fallback bytes are never persisted under
    // the user's key.
    brokenimages: {
        name: 'brokenimages',
        active: '2024-01-01T00:00:00',
        created: '2016-01-01T00:00:00',
        id: 10,
        post_count: 1,
        reputation: 25,
        blacklists: [],
        stats: { followers: 0, following: 0, rank: 0 },
        metadata: { profile: {
            name: 'Broken',
            profile_image: BROKEN_AVATAR_URL,
            cover_image: BROKEN_COVER_URL,
        } }
    },
    // Posting avatar, cover only in legacy json_metadata: the request path keeps
    // the default cover, and verification must agree.
    legacycover: {
        name: 'legacycover',
        active: '2024-01-01T00:00:00',
        created: '2016-01-01T00:00:00',
        id: 10,
        post_count: 1,
        reputation: 25,
        blacklists: [],
        stats: { followers: 0, following: 0, rank: 0 },
        metadata: { profile: { name: '', profile_image: 'https://example.com/posting-avatar.jpg', cover_image: '' } }
    },
    // bridge returns an empty avatar; deliberately has NO mockAccounts entry so
    // condenser_api.get_accounts resolves to [undefined] — simulating a transient
    // get_accounts failure during the fallback.
    ghostbridge: {
        name: 'ghostbridge',
        active: '2024-01-01T00:00:00',
        created: '2016-01-01T00:00:00',
        id: 9,
        post_count: 1,
        reputation: 25,
        blacklists: [],
        stats: { followers: 0, following: 0, rank: 0 },
        metadata: { profile: { name: '', profile_image: '', cover_image: '' } }
    }
}

before(() => {
    // mock out hive rpc calls
    rpc.call = async (method: string, params: any = []) => {
        switch (method) {
            case 'condenser_api.get_accounts': {
                const names = (params as string[][])[0]
                assert.equal(names.length, 1, 'can only mock single account lookups')
                const account = mockAccounts[names[0]]
                // Return a fresh copy each call, like a real RPC response.
                return [account ? structuredClone(account) : account]
            }
            case 'bridge.get_profile': {
                const username = (params as any).account || (params as any[])[0]
                const profile = mockProfiles[username]
                // Fresh copy so consumers that mutate the profile don't corrupt the fixture.
                return profile ? structuredClone(profile) : null
            }
            default:
                throw new Error(`No mock data for: ${ method }`)
        }
    }
})

after(() => {
    rpc.call = async () => {
        throw new Error('RPC CALL AFTER UNIT TESTS')
    }
})
