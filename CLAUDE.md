# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Hive-powered image hosting and proxying service built with TypeScript, Koa, and Sharp. Provides authenticated image uploads via Hive blockchain signatures and image proxying/resizing capabilities with fallback support. Deployed at `i.ecency.com` behind Cloudflare CDN (this is `service_url` in config and the host all self-referential URLs are built from). `images.ecency.com` remains a CDN-fronted alias for historical URLs, and `img.ecency.com` is a non-CDN direct origin (manual user opt-in only, not for automatic fallback).

## Development Commands

### Setup and Development
```bash
make devserver           # Start hot-reloading development server with bunyan logging
yarn install             # Install dependencies (also: make node_modules)
```

### Building
```bash
make lib                 # Compile TypeScript to lib/ directory
make                     # Same as make lib
```

### Testing and Quality
```bash
make test                # Run unit tests (optionally: make test grep='pattern')
make ci-test             # Run full CI test suite (audit gate, lint, coverage)
make coverage            # Run tests with HTML coverage report in reports/coverage
make lint                # Auto-fix linting issues with eslint
```

The audit step is `scripts/audit-gate.js`. It fails on any high or critical advisory, dev dependencies included, unless `scripts/audit-allowlist.json` lists its GHSA id for that package and the top-level dependency it comes through, with the reason. Moderate and low advisories are counted but do not fail, and a listed id that is no longer reported is printed for removal. The list holds tar under node-gyp (build time only; tar 8 breaks node-gyp's header install).

### Running Single Test
```bash
NODE_ENV=test mocha --require ts-node/register test/[filename].ts --grep 'test pattern'
```

## Architecture

### Core Application Structure

**Entry Point** (src/app.ts)
- Koa application setup with cluster support for multi-worker deployment
- Worker count configurable via `num_workers` (0 = auto-detect CPU count)
- CORS enabled for GET/POST/OPTIONS with wildcard origin
- Error handling middleware logs API errors (>=500) vs handled errors (<500)

**Routing** (src/routes.ts)
- `/` - Healthcheck endpoint with version info
- `POST /:username/:signature` - Upload with Hive signature verification
- `POST /hs/:accesstoken` - Upload with HiveSigner token in the path (legacy form, shipped apps use it forever)
- `POST /hs` (and `/webp/hs`) - Same handler, token in `Authorization: Bearer <token>`; the path token wins if both are sent. Registered before `/:username/:signature`, which would otherwise match `/webp/hs`
- `GET /:hash/:filename?` - Serve uploaded images from upload store
- `GET /p/:url` - Proxy and resize with query params (width, height, mode, format)
- `GET /:width(\\d+)x:height(\\d+)/:url(.*)` - Legacy proxy (deprecated, redirects to `/p/` with `_src=legacy`)
- `GET /u/:username/avatar/:size?` - User avatars (small=64px, medium=128px, large=512px)
- `GET /u/:username/cover` - User cover images
- `/webp/*` variants for WebP format output (deprecated, format auto-detected via Accept header)

### Key Components

**Image Processing** (src/proxy.ts, src/image-resizer.ts)
- Sharp-based pipeline for resizing/format conversion
- Scaling modes: `cover` (center-crop) and `fit` (aspect-preserve)
- Output formats: `match`, `jpeg`, `png`, `webp`, `avif`
- Format auto-negotiation: prefers AVIF > WebP > match based on Accept header
- AVIF encoding: quality 50, effort 2, chroma 4:2:0 (`AVIF_OPTIONS` and `AVIF_EFFORT` in constants.ts). 4:2:0 keeps the AV1 stream in the Main profile: sharp's default 4:4:4 writes the High profile, which many Android phones cannot decode (every image stayed blank in the Ecency app). A stored variant still in the High profile (any `av1C` in its head, the alpha plane's included) is converted from its own stored bytes when read and written back (`mainProfileVariant` in avif-repair.ts, for the `/p/`, avatar and cover paths): no original or fetch needed. The repair never makes a hit wait: it runs only on an encode slot free right now (`shedAt: 0`, whatever the size, so small avatars are gated too) and never queues, since a wait could outlast the edge's first-byte timeout. One repair per key and one per encode slot run per worker, and only a variant of at most `REPAIR_MAX_BYTES` is read into memory. A key whose conversion failed is not tried again for `FAILED_TTL_MS`. Whenever the repair does not happen (busy, already running for the key, too large, failed), the stored bytes are served `deferred`: `Cache-Control: no-cache, no-store` (`DEFERRED_CACHE_CONTROL`; `no-cache` keeps it out of Varnish) and never a 304, so no cache in front keeps the High profile copy and a later request repairs it. Never a 503 or placeholder in place of a stored hit. The write-back replaces the key only while it still holds the bytes that were converted (`replaceIfUnchanged`; the fs store writes the new blob first so the compare and the rename are back to back), so a repair never brings back an invalidated variant or overwrites the render stored after it (a write landing between that compare and the rename is the one race left; closing it would need a cross-worker lock shared with invalidation). A conversion whose key changed meanwhile is still served to its client, but `deferred`, so no cache keeps the old picture. A legacy (`_src=legacy`) request gets the conversion but never stores it. A `format=match` hit for a client that cannot take AVIF skips the repair: the match fallback converts the stored bytes to what it takes. The repair re-encodes already-lossy q50 bytes at q50: measured 0.2-0.7 dB PSNR below a fresh 4:2:0 render of the original; matching it took q80 at ~1.8x the bytes, so q50 stays. Edge copies served before this change are High profile and were sent immutable for a year, so the AVIF cache-key tag changed with the encoding (`avif` to `avif420`, see Cloudflare below): AVIF requests moved to fresh keys with no purge. A `format=match` render that keeps an AVIF source also goes through `AVIF_OPTIONS` (sharp re-encodes the input format with its 4:4:4 default). Never write AVIF without `AVIF_OPTIONS`. Measured on five real proxy images: effort 2 is 1.6-2.3x faster than effort 3 at the same size or smaller (92-100% of its bytes). Do not lower further — effort 1 is not reliably faster and effort 0 is ~8% larger; effort 4 is ~6x slower than 3 for <1% size reduction
- WebP first for AVIF clients (#94, `webpFirstForAvif` in src/proxy.ts): a negotiated request (`format=match` or none) whose Accept picks AVIF and also names WebP (`supportsWebP`; a client without WebP keeps the AVIF render), at a size the encode gate covers (`encodeNeedsSlot`), with no AVIF variant stored, is answered with the WebP variant instead: rendered and stored under the WebP key if missing, and sent as an `AvifStandInImage` (`kind: 'standin'` in src/served-image.ts: stored as the real WebP first, then served with `AVIF_STAND_IN_CACHE_CONTROL`, `public,max-age=600`, and the WebP variant's own validator), never immutable. Once that WebP is stored, a later request renders the AVIF only if an encode slot is free right now (`encodeLimitStats`: none queued, one idle); otherwise it gets the stored WebP again, short-lived. The original comes from a store the render path reads (`origStore`, the upload store for a rescued original, the retention store), or, when none has it (above `max_cached_original_size`, so never stored, or pruned), from one optional upstream fetch (#96, src/avif-upgrade.ts): one at a time per source, at most one per encode slot in a worker, `AVIF_UPGRADE_FETCH_MS` for the whole mirror walk, and a source whose upgrade failed is left alone for `UPGRADE_FAILED_TTL_MS`. It runs `fetchImageWithFallbacks` with `optional`, which throws when the chain fails: no negative-cache entry (that would hand other readers the placeholder), no default image, no Sentry report. The fetched original is never stored, only the AVIF, and only when it shows the same picture as the stored WebP (`samePicture`: same size, no cell of a 16x16 grid further off than `COMPARE_MAX_DIFF`), since a host may answer 200 with a "removed" picture by now. Without it an image over the cap would stay WebP for AVIF clients for good; one whose source needs longer than that budget still does. The stored WebP is read once: its head decides, and the same stream answers. The AVIF upgrade is optional and never ends worse than the stored WebP: when the variant guard refuses it, the original cannot be fetched, read or decoded, the encode slot was taken meanwhile (the upgrade's encode has a queue of 0, `runEncode` `queueLimit`), or the render is not real, it throws `AvifUpgradeFallback` before anything is sent and `proxyHandler` runs the request again in stand-in mode (`avifUpgradeFallback` in ctx.state), which serves the stored WebP. Never a placeholder, a wait for a slot or a 429 for the upgrade. A stored WebP-key variant that is not a still WebP (`isStillWebp` on its first 21 bytes: an animated WebP, or a source passed through such as a small GIF) is the final answer, served immutable: the AVIF render of an animation is that same WebP, so it is never encoded twice. An authenticated `invalidate` of a negotiated AVIF URL also removes the WebP sibling. So the AVIF encode, the costliest we run, is spent only on sizes asked for more than once. Every AVIF-capable client decodes WebP, so the body is safe under the edge's AVIF cache key; the short lifetime is what lets the AVIF replace it. The WebP carries the WebP variant's ETag, so it is never confirmed against the AVIF. Not for an explicit `format`, sizes below the gate (cheap either way), blur, a legacy (`_src=legacy`) request (never stored, so it would never get past the WebP), or an authenticated `invalidate`/`ignorecache`. Known gap: the edge files every AVIF Accept under one key, so a client that takes AVIF but not WebP can be handed a cached stand-in WebP (as it already could a cached animated WebP); no browser sends such an Accept. A WebP-group client reads the same stored WebP as an ordinary immutable hit. The variant-walk guard counts the WebP render (it runs after this decision)
- Max dimensions enforced: standard (1280x1280) and custom (2000x2000)
- Fallback system: attempts multiple mirror URLs if primary source fails
- Animated sources (src/animated.ts): a GIF or animated WebP over `animated_passthrough_max_size` (100KB) is re-rendered at the requested size, as animated WebP for a client that takes WebP and as GIF otherwise. Never to AVIF/PNG/JPEG: handed a multi-page pipeline libvips writes the frames as one tall "filmstrip" still. Only when libvips counted the frames itself (`pages > 1`): it does not read APNG animation, so an APNG loads as one page and keeps the passthrough. The render is served only if it is smaller and its container keeps what the check compares: still animated (2+ frames), the same total duration and the same loop count (`animationLost`; per-frame timing and content are not compared); otherwise the source bytes go out untouched. Never judge it by frame count: libwebp merges consecutive identical frames and adds their delays (150 frames to 35 in production, playing identically), and a count check threw those valid renders away. Only when the source container cannot be read is the exact planned count required. Both sides are read off the containers, not by asking libvips again, since libvips dropping frames is the thing being guarded against
- `?blur=1` LQIP placeholders render from the first frame of an animation, never from every frame
- Sharp toBuffer failures: serves original unprocessed bytes for all three paths (upload, cached, fetched) — browsers are more lenient than Sharp at decoding images. Except a `?blur=1` request: it gets a 1x1 transparent GIF with `Cache-Control: no-cache, no-store` (never stored; `no-cache` is what keeps it out of Varnish, which otherwise holds `?blur=` URLs for 24h). A placeholder is never worth more bytes than the image it stands in for (#60)
- Busy encoder (`max_queued_encodes`, per worker, default 8 per encode slot): the main `/p/` render opts into a bounded queue (`runEncode(..., {shedWhenBusy: true})`). When the queue is full the render is refused at once (nothing runs). A small original (at most `max_cached_original_size`) that is JPEG, PNG or GIF goes out unresized as a `busy` ServedImage: `Cache-Control: public,max-age=60` (`BUSY_CACHE_CONTROL`), its own ETag, never stored, so the next request after recovery renders the real variant. Anything else (larger, WebP, AVIF, ...) gets 503 `no-store` with `Retry-After: 30`. The stand-in decision never depends on the request's Accept: the CDN does not key on Accept, so the cached answer must be decodable by every client of that URL. Never the variant's year: under the variant URL a full-size original would replace the thumbnail at the edge. Avatars, covers, animations and the match conversion of a cached variant still queue as before; the AVIF repair of a cached variant never queues (see AVIF encoding above)

**Upload System** (src/upload.ts)
- Hive signature verification: `secp256k1_sign(sha256('ImageSigningChallenge'+image_data))`
- Rate limiting via Redis (700 uploads per week default)
- Reputation threshold check (min 10 reputation)
- Max image size: 20MB (`max_image_size`, configurable) for uploads. A proxied source may be larger, up to `max_fetch_size`; its render is stored, its original is not
- Multipart parsing with Busboy, single file per request
- HiveSigner tokens (`/hs` routes): the signed message type must be `login`, `posting`, `offline`, `code` or `refresh`, and it must name an `app`. A message carrying a `code_challenge` key (any value, null and empty included) is refused: it is a PKCE code, valid only through HiveSigner's token exchange, which checks the verifier the upload never sees (#85)
- Content hash stored as multihash identifier

**Storage Abstraction** (src/common.ts, src/s3-store.ts)
- Upload store: S3-compatible (Hetzner/B2 object storage) — holds user uploads (irreplaceable originals)
- Proxy store: Sharded filesystem (src/sharded-fs-store.ts) — distributes files into subdirectories by the first 6 chars of the key (`SHARD_LEN`), backwards-compatible with flat layout via automatic migration. A blob is written to `<root>/.tmp` and renamed over its key (atomic: a reader never sees it emptied or half written); temp files a killed worker left there are swept when a store starts and hourly after (older than `STALE_TMP_MS`). This is the resize/proxy cache and is safe to LRU-prune. A miss writes **two** entries: the rendered variant under `imageKey`, and (optionally) the untouched original under `origKey`. The original is only a shortcut for re-rendering a *different* variant without a second upstream fetch, and it is the expensive half — on the live store the median file is 69KB but the 10% over 1MB hold 67% of the bytes. `shouldCacheOriginal()` in src/proxy.ts skips originals above `max_cached_original_size` (default 1MB, 0 disables) so the cache is not dominated by a long tail of large sources
- Retention store (optional): S3-compatible archive for originals whose upstream origin is dead, migrated off local disk so the proxy store can stay prunable. On a proxy-store miss the read handlers (`proxy.ts`, `cover.ts`, `avatar.ts`) consult upload store then retention store **before** the network fetch fallback (next to it when a store is late, see below); a retention hit is served by byte-sniffing (`mimeMagic`), not the stored S3 content-type. Configured via `retention_store`; absent → `retentionStore` is `undefined` and every read site null-checks
- `isArchiveStore()` marks the upload and retention stores as **origins, not caches**: cache-bypass flags never skip them and the corrupt-content recovery path never deletes from them (they hold the only copy)
- A late store (#99, `originalOrFetch` in src/stored-original.ts, used by `proxy.ts`, `avatar.ts` and `cover.ts`): an object store now and then leaves one object unanswered for seconds; asking again does not help, but the request that waits is answered as soon as the object is free. So when the lookups take longer than `STORE_LOOKUP_WAIT_MS` or the read longer than `STORE_OP_TIMEOUT_MS`, neither is given up: the mirror walk starts next to it as an `optional` fetch, the first real image wins, and only when both have nothing does the default image go out. A fetched image is a `passthrough` (an hour of freshness, never stored) unless every store has said no: an old host may answer with some other picture than the archived one, and an upload that could not be read must not be written over. A failed walk is negative-cached only when no store says that it holds the original. An AVIF upgrade has a stored WebP to answer with, so the lookup and the read together get `STORE_LOOKUP_WAIT_MS`, and it does not fetch when a store did not answer. GETs go through an S3 client of their own (`readClient`) whose request floor is `SERVE_READ_TIMEOUT_MS`, so a read is one long wait and not two short ones: every `createReadStream` on a request path must pass a signal
- Configurable via `upload_store`, `proxy_store`, and `retention_store` in config
- Custom S3 store implementation using @aws-sdk/client-s3 v3. Its read stream destroys the S3 body when the reader closes it early (a head sniff, an abandoned hit): `pipe()` does not pass that back, and the body would hold its connection until the socket timeout
- Migration script: `scripts/migrate-to-shards.sh` for bulk migration of flat proxy store to sharded layout

**Hive Integration** (src/common.ts)
- RPC client with failover across multiple Hive API nodes
- Account/profile fetching cached in Redis (300s TTL), shared across all workers
- Negative cache: failed RPC lookups cached as null for 30s to prevent thundering herd
- Signature verification against blockchain account posting authority (uses cached account data)

**Fallback System** (src/fallback.ts, src/fetch-image.ts)
- Multiple mirror attempt strategy for failed image fetches
- HTTPS upgrade: http:// URLs are tried as https:// first (many servers block HTTP but serve HTTPS fine, e.g. hivebuzz.me)
- Mirror chain (URL without query params): HTTPS upgrade → original URL → (imgur hosts only) DuckDuckGo image proxy → images.hive.blog/p/ → steemitimages.com/p/ → images.hive.blog/0x0/ → steemitimages.com/0x0/ → img.leopedia.io/0x0/ → wsrv.nl
- Mirror chain (URL with query params): same up to steemitimages.com/p/, then wsrv.nl → images.hive.blog/0x0/ → steemitimages.com/0x0/ → img.leopedia.io/0x0/
- imgur (`imgur.com` and its subdomains) refuses datacenter networks, so the origin and every public mirror fail for it. Those URLs get `external-content.duckduckgo.com/iu/?u=<encoded https url>` right after the origin (#62). It is an undocumented third-party endpoint, so it stays scoped to imgur; a first-party egress is tracked in #63. It answers a missing or non-image source with a 4xx, which the chain already treats as a failed candidate
- URLs with query params: /p/ routes (base58) tried first (preserves params), /0x0/ routes tried last (lose params)
- Serves default fallback image if all mirrors fail
- Cache-Control: 2 minutes (max-age=120) for fallback images, 1 hour for successful avatars/covers, 1 year immutable for proxy images
- Default/fallback images are never stored persistently, in **any** handler. Bytes travel as a `ServedImage` (`src/served-image.ts`) whose `kind` is `real`, `fallback`, `passthrough`, `busy` or `standin` (the stored WebP answering a negotiated AVIF request, see WebP first above; only `real` is ever stored): a render inherits its source's kind (`derive`), a real fetch inside a substituted request is still a fallback (`worstOf`), and `storeImage` refuses the fallback kind so no call site has to remember the check. Cache-Control (`cacheControlFor`: 120s for a fallback) and the ETag (`etagFor`: a fallback gets its own deterministic ETag, never the key's) are derived from the value, not from a flag beside it. Storing a fallback would be indistinguishable from a real image on later requests and would be served at the normal freshness; sharing the real ETag would let a cache revalidate a placeholder against the recovered image. The one deliberate exception is a *profile-lookup* fallback (`isProfileFallback`, a transient RPC miss): it derives both keys from the default image's own URL, so it never occupies a user's key and is safe to cache; the response still carries the fallback header and ETag
- Sentry tracking: `captureImageFailure()` reports all_fallbacks_failed, unsupported_content_type, metadata_extraction_failed, sharp_tobuffer_failed, all_mirrors_exhausted

**Blacklisting** (src/blacklist.ts)
- Account blacklist for upload blocking
- Image URL blacklist for serving (redirects to default avatar)
- DMCA blacklist checked on every proxy request before cache lookup

**Error Tracking** (src/sentry.ts)
- Sentry integration for production error tracking
- `captureImageFailure()` captures image processing failures with context (URL, content type, error details)
- Optional via config — service works without Sentry configured

### Proxy Storage Protection

Legacy proxy routes (`/{W}x{H}/{url}`) redirect to `/p/{base58}` with a `_src=legacy` query param. The proxy handler skips all `storeWrite` calls for legacy requests — images are still fetched, processed, and served, but not persisted to storage. This prevents abuse of the open proxy as free image storage, since the legacy URL format is trivially constructed by anyone.

Modern `/p/{base58}` route (used by Ecency frontends via `proxifyImageSrc()`) stores images normally. Both vision-web and vision-mobile exclusively use the `/p/` base58 format for proxy URLs.

### Related Projects

**vision-web** — Ecency web frontend
- Uses `@ecency/render-helper` package for image proxification
- `proxifyImageSrc()` constructs all proxy URLs as `/p/{base58}?format=match&mode=fit`
- User can manually select image server in preferences (images.ecency.com, images.hive.blog, img.ecency.com)
- No automatic fallback to img.ecency.com (removed — caused CPU exhaustion on non-CDN origin)

**vision-mobile** — Ecency mobile app
- Uses same `@ecency/render-helper` for proxy URL construction
- Avatar/cover URLs use `/u/{username}/avatar|cover` format directly
- All other images go through `proxifyImageSrc()` → `/p/{base58}` format

**Hive ecosystem context**
- images.hive.blog — Hive's official image proxy, adding domain whitelist + proxy-auth token support (condenser MR #443)
- proxy-whitelist — HAF app that indexes image URLs from Hive blockchain posts into a PostgreSQL whitelist; images.hive.blog uses it internally (not publicly exposed)
- Condenser proxy-auth tokens are preview-only; published posts use standard proxy URLs without tokens

## Configuration

Configuration uses the `config` module with TOML files in `config/`:
- `default.toml` - Base configuration
- `local-development.toml` - Local dev overrides
- `test.toml` - Test environment config
- Load order: env vars > `config/$NODE_ENV.toml` > `config/default.toml`

Key configuration sections:
- `port`, `num_workers`, `proxy` - Server settings
- `rpc_node` - Hive API endpoint
- `B2_ACCESS_KEY_ID`, `B2_SECRET_ACCESS_KEY`, `b2_url` - B2 storage
- `MINIO_ACCESS_KEY_ID`, `MINIO_SECRET_ACCESS_KEY`, `minio_url` - MinIO storage
- `redis_url` - Redis for rate limiting and shared profile/account cache
- `upload_limits` - Rate limit config (duration, max, reputation, app credentials)
- `upload_store`, `proxy_store` - Blob store configurations
- `max_image_size`, `max_image_width`, `max_image_height` - Size limits (`max_image_size` defaults to 20MB)
- `max_fetch_size` - Largest answer to an upstream fetch (default 50MB), counted as received and as unpacked (`fetchUrl`). A larger original ends the mirror walk and is negative-cached for the full TTL
- `max_cached_original_size` - Largest original the proxy cache keeps a copy of (default 1MB, `0` disables). Does not apply to avatar/cover originals, which are a bounded, frequently re-read set worth ~0.1% of the store
- `animated_passthrough_max_size` - Largest animated source served through untouched (default 100KB). Above it the animation is re-rendered at the requested size; see src/animated.ts
- `max_animated_input_pixels` - Frames x source width x height an animated source may be READ at (default 300M)
- `max_animated_output_pixels_webp`, `max_animated_output_pixels_gif` - Frames x output width x height an animated render may WRITE, per output encoder (defaults 50M and 15M). Two numbers because GIF has to quantise every frame to 256 colours and WebP does not: measured over 144 renders of 13 real post GIFs, GIF costs 1.7x WebP at the median, 8x at p95 and ~18x on the same source at the same box. Past ~15 MP a re-encoded GIF saves a median 7% for several seconds of work. Replaces the single `max_animated_output_pixels` (removed, not aliased)
- `default_avatar`, `default_cover` - Fallback images
- `variant_guard_max_variants`, `variant_guard_window_seconds`, `variant_guard_edge_token` - Variant-walk guard (defaults 4, 300s, no token; 0 disables). See below
- `sentry_dsn` - Optional Sentry DSN for error tracking
- `invalidate_token` - Optional token for cache invalidation API
- `cloudflare_token`, `cloudflare_zone` - Cloudflare cache purging
- `varnish_url` - Optional Varnish address for banning a changed avatar or cover

Environment variables can override TOML values (see config module docs).

## Deployment

### Docker
Multi-stage Dockerfile with vips/heif/aom dependencies for image processing:
- Build stages: Node 24 on Debian trixie. libvips 8.18.8, libheif 1.23.7, libaom 3.11.0, libde265 1.0.15 and dav1d 1.5.0 are built from source (dav1d is built but nothing links it), and sharp's binding is compiled against that libvips. sharp 0.35 has no install script, so the Dockerfile runs its `install/build.js` itself after `yarn install`, then deletes the prebuilt `@img/sharp-*` packages (never `@img/colour`, which sharp needs at runtime). sharp's source refuses a libvips older than its `config.libvips` minimum, so a sharp bump that needs a newer libvips fails the build
- Runtime stage: Node 24 trixie-slim with the Debian libraries libvips loads. librsvg (SVG sources) is the one decoder taken from Debian; a build guard requires the trixie-security package with the CVE-2026-96889 fix
- libvips 8.18 decodes PNG with libpng, not libspng. libpng renders damaged PNG data leniently (`failOn: 'none'`) where libspng refused it, so a corrupt PNG is rendered rather than passed through as original bytes
- Any codec or base change alters encoder output, and `/p/` responses are cached immutable for a year. A/B the new image against the running one on a real corpus (content type, dimensions, fallbacks, PSNR) before deploying
- Healthcheck: GET /healthcheck every 20s
- Default port: 8800

### Avatar and cover changes
`src/profile-change.ts`. Every fresh profile lookup records the avatar and cover URL it served (Redis `profile:images:<user>`, 3h, longer than Varnish ttl + grace and the CDN max-age). When the next fresh lookup resolves to something else, a clear is queued: ban the user's paths in Varnish, then prefix-purge them at the CDN, in that order, since a CDN miss refills from Varnish. The short-ttl profile from a failed account lookup is never recorded, as its images may be wrong only because that lookup failed.
- **Truth comes from hived.** bridge (hivemind) trails the chain, and RPC failover can land on a node that trails further. Whenever the images may have changed (every watcher lookup, and any request lookup that differs from the record) `loadProfile` takes them from a fresh `condenser_api.get_accounts` (`imagesFromAccount`: the same merge as the bridge lookup plus its legacy fallback, so verifying never changes what is served). A failed account lookup makes the result incomplete, so the watcher retries. On the request path an unreadable record skips the check, so a Redis outage does not double the RPCs. A mixed-case `u`, `avatar` or `cover` segment also 301s to the lowercase path.
- Pending work is one Redis sorted set, `profile-watch:due`, scored by due time, so a restart or lock handover loses nothing. Members: `refresh|<user>|<n>|<since>` and `clear|<user>|<kind>|<pass>|<since>|<part>` (part `all`, or `cdn` once the ban succeeded). A worker claims a due member by moving its due time to the end of a 2 min lease (Lua, atomic), so two lock holders never run the same one, and a worker that dies mid-task leaves it to come due again. Finishing removes it, and a refresh retry moves it, only if its score still equals the lease, so a member re-added meanwhile by a newer update keeps its later time. A drain stops starting work after 15s, inside the 30s lock lease. The clear is queued before the record moves, so a failed queue write is seen again on the next lookup.
- A clear leaves the queue only when both the ban and the purge confirmed (`success: true`). A failed ban retries both; a failed purge after a good ban retries only the purge. Retries back off from 30s to half the time since the change (max 15 min) and give up after 2h, when every layer has expired the old image anyway. Pass 1 queues pass 2 for after the fetch deadline plus 15s, for renders that read the old profile and landed after pass 1.
- One worker holds a Redis lock, drains the queue, then follows the chain. The drain runs first and on its own, so queued clears never wait on a failing chain node; a failed chain poll pauses polling for 30s. Any `account_update`/`account_update2` write to either metadata field queues lookups 20s and 90s later for that account, recorded or not (about a dozen an hour chain-wide). Each update gets its own pair, so the newest always gets the full window. A failed or incomplete lookup retries with the clears' backoff until 2h after the update, recorded or not. A watcher lookup with no record clears both kinds, since a missing record (lost, or a lookup during hivemind lag that cached the old image) does not prove nothing is cached. The cursor advances only after those queue writes succeeded, never expires, and after a lag longer than the record lifetime (or when missing) replays the last 3600 blocks. Record and cursor reads and record writes throw on a Redis error rather than reading as missing; callers retry.
- Every cache layer, and what clears it on a change:
  - Browser: no purge can reach it, so the VCL sends successful avatars and covers as `public,max-age=120,s-maxage=3600`. Browsers revalidate after 2 minutes (mostly a 304 from the CDN edge); the CDN keeps an hour and is purged.
  - Cloudflare: key = scheme + host + path + query + `Origin` and other request headers (Pro cannot exclude them; `Accept` is not in the key). Cleared by a prefix purge of `<host>/u/<user>/<kind>` on both hostnames, which (verified live 10-23) clears every size, trailing slash, query and header-keyed copy. Prefixes are case-sensitive, so a mixed-case or percent-encoded name (checked on the raw path) 301s to the plain lowercase path.
  - nginx: no cache, proxies to Varnish with `Host`.
  - Varnish: key = URL + Host, `Vary: Accept`. Cleared by the `BAN`, which matches every size, route, hostname, case and query.
  - imagehoster stores: resized variants and originals are keyed by the source URL, so a new avatar URL is a new key. A different image published at the SAME URL is not detected (only `?invalidate=1` clears it).
  - Redis profile cache (`profile:hive:`, `profile:account:`): rewritten by the watcher's fresh lookup. Redis here has `maxmemory 0`, `noeviction`, RDB snapshots but no volume: recreating the container loses the records and queue, which the no-record clear makes harmless.

### Varnish
VCL template at `config/varnish-user.vcl`.
- Caches only /u/* (avatars/covers) and ?blur= URLs. Unlike Cloudflare, Varnish honours `Vary: Accept` itself, so it keeps one copy per Accept value
- A ?blur= object lives as long as the backend's max-age says, at most 24h; one that lives shorter (the default image, a temporary picture) also gets a short grace
- Passes proxy images and uploads through (cached by Cloudflare instead)
- Fallback avatars detected by max-age=120, cached only 2 minutes. This is a header-level contract: the handlers still emit max-age=120 for every fallback render, so the VCL branch is unaffected by the fact that fallbacks are no longer written to the blob store
- `BAN` with `X-Ban-User` and `X-Ban-Kind` (avatar|cover) drops every cached size, route, hostname and letter case of one user's image. It matches `obj.http.x-url`, which `vcl_backend_response` stores and `vcl_deliver` strips, so the ban lurker can retire it. Objects cached before that VCL have no `x-url`, so ban `^/u/` once after loading it. Only the `banners` ACL (the imagehoster container's Docker network, 172.18.0.0/16) may send it; loopback is excluded because public traffic arrives from nginx there
- After deploys: ban avatar cache. Note the original reason for this (fallback bytes persisted in the proxy store under a user's key, outliving the 120s response) no longer applies — those are never stored now, so a ban only clears edge-cached responses

### Cloudflare
- Page rule: `cache_everything` for the image domain
- Tiered cache enabled, Polish off, sort query string on, strong ETags on
- **Cloudflare ignores `Vary: Accept`**: it caches one body per URL. Without help, the first client to warm a negotiated URL (`/p/` with `format=match` or no format, and `/u/` avatars and covers) would fix its format for everyone, a large PNG for AVIF browsers or AVIF for clients that cannot decode it (#61). Four URL rewrites in the `http_request_transform` phase append a cache-key tag before the cache lookup: `&_acc=avif420` (Accept names `image/avif`), `&_acc=webp` (names `image/webp` but not AVIF), `&_acc=0` (names neither type at all), `&_acc=x` (mentions AVIF or WebP but neither as a bare item: never cacheable, since the origin answers no-cache, no-store to any tag that is not the request's own group and never computes `x`). Explicit formats, `amp;` keys and already-tagged queries are skipped; the edge reads the parsed, decoded args (`http.request.uri.args`), not raw substrings, lower-cases Accept, and files a client into the AVIF or WebP group only when that type is a whole, bare list item (at the start or after a comma, at the end or before a comma: never `ximage/avif`, never with parameters or spaces). Any parameter (`q=0` in any spelling, `q=0.5`, extensions) drops it to a lower group, where at worst the origin disagrees and answers no-store. A cache HIT never reaches the origin's guard, so the edge must never file a client that refused a type into the group that type is cached for. `scripts/cloudflare-accept-buckets.sh purge <url>...` clears every group's key for a URL on every host; use it for a reported wrong image, never a `/p/` prefix purge (that empties the whole image cache). Cloudflare keys the result literally: original query + `&_acc=<group>`, i.e. `?&_acc=avif420` for an empty query (`?_acc=avif420` is a different key), so `expandPurgeUrls` adds those three keys per host for negotiated URLs (and the `avif420` key for an explicit `format=avif` URL); exact-URL purges would otherwise clear nothing. The origin never renders from `_acc`, but polices it (`src/cache-key-tag.ts`, before the routes): a tag that is not exactly the group the request's own Accept falls into (by `supportsAvif`/`supportsWebP`, so case and `q=0` included), or a repeated tag, is answered `Cache-Control: no-cache, no-store` (`no-cache` too: the VCL keeps an avatar or cover unless it says `no-cache`, and rewrites the header to a cacheable one, so a bare `no-store` was cached at Varnish and the CDN). Without that a client could send `?_acc=0` with an AVIF Accept and cache AVIF under the key JPEG-only clients are rewritten to (reproduced live before the guard). It also strips `_acc` from redirect `Location`s, and, as a backstop for any query shape the edge skipped, answers `no-cache, no-store` to an untagged negotiated non-redirect response when the request carries the CDN's `x-edge-token` (so only with `variant_guard_edge_token` configured). Never give the tag a meaning. `scripts/cloudflare-accept-buckets.sh apply|verify|rollback` manages the rules (CF_API_TOKEN + CF_ZONE_ID); it writes them first in the phase because a later rewrite of the query wins. Profile-change purges are prefix purges and the Varnish ban regex allows a query, so both still clear tagged avatar URLs
- The AVIF tag also names the AVIF encoding (`AVIF_CACHE_KEY_TAG` in src/utils.ts): `avif420` is 4:2:0, the AV1 Main profile. It replaced `avif`, whose edge copies are 4:4:4 (High profile, blank on many Android phones). A fifth rewrite tags explicit `format=avif` `/p/` requests with it too (one body for every client, so only the key changes; the origin ignores a tag on a non-negotiated request). Whenever the AVIF the origin writes changes, bump the tag in src/utils.ts and the script together (a test checks they agree), keep the old one in `PREVIOUS_AVIF_CACHE_KEY_TAGS`, deploy the origin, then `apply` the rules: every AVIF request moves to a fresh key with no purge, and the WebP and catch-all groups stay warm. The origin accepts a previous tag for the AVIF group (what it sends there is right for those clients), so the order cannot leave AVIF clients uncached
- The `_acc=0` group mixes clients that name no image type (`*/*`, most bots) with ones that list only JPEG/PNG. For an AVIF or HEIF *source* the first get the source passed through, which the second cannot decode, so the guard also answers `no-cache, no-store` for an AVIF/HEIF body under `_acc=0`. Those requests always reach the origin; JPEG/PNG answers in that group stay cacheable
- After deploys: purge avatar prefix. As with Varnish, this no longer has to undo persisted fallbacks; it only clears edge copies, which expire on their own in 120s for fallback renders
- The Cloudflare purge of an avatar or cover goes out once the fetched original is stored, or the render of an original that is too large to store. A failed fetch triggers none, so a transient upstream outage leaves the previously cached good avatar in place instead of replacing it with the default

Docker Compose configured for 4 replicas with rolling updates and resource limits.

## Testing

Tests in `test/` directory use Mocha + ts-node. Key test files:
- `test/upload.ts` - Upload signature verification
- `test/proxy.ts` - Image proxying, resizing, and storage behavior
- `test/proxy-formats.ts` - Format conversion (AVIF, WebP, JPEG, PNG)
- `test/animated.ts` - Animated sources keep their frames (fixture GIF written by hand in `test/animated-gif-fixture.ts`, so it does not depend on the encoder under test)
- `test/avatar.ts` - Avatar endpoint
- `test/profile-change.ts` - Avatar/cover change detection, Varnish ban, chain op filter
- `test/cover.ts` - Cover image endpoint
- `test/serve.ts` - Direct image serving
- `test/legacy-proxy.ts` - Legacy proxy redirect behavior
- `test/lenient-decode.ts` - Damaged sources still render (`failOn: 'none'`; sharp 0.35 silently ignores the old `failOnError`)
- `test/sharp-concurrency.ts` - libvips stays at one thread per worker with `MALLOC_ARENA_MAX` set
- `test/blur-placeholder.ts` - A failed blur render answers a transparent pixel, never the original
- `test/variant-guard.ts`, `test/encode-shed.ts` - Variant-walk guard, bounded encode queue
- `test/webp-first.ts` - WebP first for AVIF clients, AVIF on a repeat request with a free encoder
- `test/utils.ts` - Utility function tests
- `test/audit-gate.ts` - The `ci-test` audit gate and its allowlist matching
- `test/store.ts` - Blob store operations
- `test/ratelimit.ts` - Rate limiting
- `test/s3-store.ts` - S3 store implementation
- `test/stalled-store.ts` - A store that answers late or never: which image goes out (#99)

Coverage reports generated with nyc (Istanbul) in `reports/coverage/`.

Note: `--exit` flag kept on Mocha as a safety net against any hanging sockets. All test files use port 0 with dynamic assignment.

## Important Implementation Notes

- All image operations use Sharp for performance
- Base58 encoding used for proxy URLs (see `base58Enc`/`base58Dec` in utils)
- ETag support for caching (src/serve.ts)
- Image metadata validation via `getSharpMetadataWithRetry` for robustness
- Cloudflare cache purging support via API (src/utils.ts)
- TypeScript 5.7 with `noImplicitAny: false`
- Compiled output in `lib/`, version.js auto-generated with git hash + timestamp
- Redis v4 in native mode (no legacyMode), fail-closed on disconnect
- sharp 0.35 under `moduleResolution: node`: its types are the ESM declarations, so there is no `Sharp.` namespace. Import types by name (`import type {Metadata, Sharp as SharpImage} from 'sharp'`). Removed options are type errors, which is how a silently ignored one (`failOnError`) shows up
- libvips reports an AVIF as format `heif` with compression `av1`; `heif` alone is not HEIC. sharp's `FormatEnum` type has no `avif` key
- Local and CI tests run sharp's prebuilt libvips, not the image's. Its libaom is newer, so AVIF bytes and sizes in tests differ from production (`tune: 'auto'` resolves to a different metric). Never pin AVIF byte sizes in a test, and A/B any libaom bump in the Dockerfile on its own
- libvips threads: the service sets `Sharp.concurrency(sharp_concurrency)` (default 1) itself. From 0.35.3 sharp no longer clamps to 1 when `MALLOC_ARENA_MAX` is set, which the Dockerfile does (`test/sharp-concurrency.ts`)
- ESM-only packages: `file-type` is pinned EXACTLY to 21.3.4 (the GHSA-5v7r-6r5c-r473 fix). It is ESM-only and is loaded through `require()` of ESM, which is on by default from Node 22.12 (the `engines` floor; production runs 24), and which breaks if a release adds top-level await, so bump it deliberately; types come from `src/types/file-type`. `multihashes` and `stream-head` stay on CJS-compatible versions

### Variant-walk guard
`src/variant-guard.ts`, called in `proxyHandler` after the stored-variant lookup misses, so a stored variant is never counted or limited.
- Identity: per client address (`CF-Connecting-IP`, IPv6 by /64) and source image, a Redis set (an in-process map without Redis) with a sliding TTL. Members are what is RENDERED: the negotiated output format, mode, width, height. The same query under different Accept headers counts once per output it produces.
- Allowance: `variant_guard_max_variants` variants; past that one render per new kind (format, mode, height) up to `EXTRA_KINDS` more, so a reader who filled it with feed sizes still gets the post image in a new format.
- Overflow: 302 to the nearest stored variant this client got, in a format it can decode, same mode and height; else 429 with Retry-After. A format names a variant, not always its bytes: an animated source (GIF or WebP) renders AVIF as WebP and JPEG/PNG as GIF, and one not worth re-rendering is stored as the source itself under whatever format was asked, so any explicit-format key may hold GIF or WebP. A client that takes WebP reads all of that: its own format plus WebP, JPEG and PNG, and AVIF if it takes AVIF too (also when an unknown `format` value rendered `match`). A client without WebP gets only `match`, when it negotiated `match`: not even its own explicit format, since a fresh render hands it the source in place of an animated WebP variant while the stored key holds the WebP. Both `no-store`, with `X-Variant-Guard`, no validators, no Vary.
- A slot is reserved atomically before the render (parallel requests must not all pass). Every request let through on a variant, the one that reserved it and any that find it already reserved, counts as in flight on it (`c:` in the `<key>:s` hash). A store marks it earned (`d:`). The slot is given back only when the last request in flight has ended and none stored it (failed fetch, default image, passthrough), so a failure cannot free a slot another request is still rendering into. Each window has a generation (`g` in the hash): a set that starts afresh clears any state left over and gets a new one, and a settle from another generation changes nothing, so an earned flag or count never carries into a new window and a late settle never re-creates expired state. The set and its state are always expired together. Legacy-route renders are never stored: they keep their slot and are never redirected.
- Skipped: no trusted client address (missing `x-edge-token` when `variant_guard_edge_token` is set, or no `CF-Connecting-IP`), `blur`, authenticated `invalidate`/`ignorecache`, blocked sources answered with the default image. Crawlers are NOT exempt (a UA is spoofable) and follow the same path: past the allowance they get a redirect to a stored variant, or a 429 when nothing compatible was rendered for them.
- Fails open: a ledger error or an answer slower than 100ms allows the request. A slow answer is not abandoned: `reserveWithin` keeps the hold the late answer may still take, and the request settles it when it ends, so a failed render never leaves a slot taken until the window expires.

## Known Issues and Gotchas

- Sharp cannot process some valid images (unusual JPEG encodings) that browsers render fine. The proxy then serves the original bytes (intentional, not a bug). The pipeline reads with `failOn: 'none'`, so a truncated JPEG renders as far as its data goes (`test/lenient-decode.ts`); a source whose metadata cannot be read at all still fails
- Animations at or under `animated_passthrough_max_size`, and every APNG (libvips reads it as one page), pass through at original dimensions and are sized by frontend CSS. Larger GIF and animated WebP are re-rendered, unless a frame or pixel budget is exceeded, or the render is not smaller or fails that animation check (see above); those pass through too (see src/animated.ts)
- Images are fully buffered in memory (each fetch up to `max_fetch_size`) — no streaming pipeline
- Proxy and avatar/cover use different key formats for the same store (multihash base58 vs hex) — by design, not worth unifying (tiny overlap, different invalidation patterns, migration risk)
- `ignorecache` and `invalidate` are both gated on the `x-invalidate-key` header against `invalidate_token`. An unauthenticated `ignorecache` is *neutralized*, not rejected: the parameter is dropped and the request resumes normal cache handling rather than 403ing, so a stray benign caller still gets its image. This is not a guaranteed cache hit — a genuine miss still fetches and renders, and Varnish passes these requests to the backend regardless. What the gate removes is the ability to force a miss on a variant that *is* cached. Blocking it at the edge would be separate configuration work.
- Every upstream fetch a request makes shares one wall-clock budget (`FETCH_DEADLINE_MS`, default 25s, overridable via `fetch_deadline_ms`). The mirror walk stops rather than starting a candidate it cannot finish, and a walk truncated that way only ever earns the short 60s negative-cache TTL because it learned nothing conclusive. The default-image fetch is reserved budget outside the deadline, so an exhausted chain still gets to *attempt* the placeholder; that fetch has its own timeouts and can itself fail, in which case the request still ends in an error. Retune without a rebuild by restarting with `NODE_CONFIG='{"fetch_deadline_ms":40000}'` — `config/` is baked into the image.
