/**
 * Bookkeeping for the AVIF upgrade of a size whose original is in no store (#96).
 *
 * An original above `max_cached_original_size` is never stored, so the AVIF that
 * replaces its stand-in WebP (#94) needs one more upstream fetch. The stored WebP
 * already answers the request, so that fetch has to stay cheap to lose:
 * - one at a time per source, and at most one per encode slot in this worker (each
 *   holds a whole original in memory, and only that many could be encoded);
 * - a source whose upgrade failed is not asked again for UPGRADE_FAILED_TTL_MS;
 * - its own short budget, AVIF_UPGRADE_FETCH_MS: a client is waiting for an image
 *   we already have. A source that needs longer keeps its WebP;
 * - the AVIF has to show the picture the WebP shows (samePicture): a host may answer
 *   200 with a "removed" picture by now, and the AVIF would be kept for a year.
 *
 * All of it is per worker: nothing is shared between processes.
 */

import Sharp from 'sharp'
import {encodeLimitStats} from './encode-limit'

/** Upstream budget of one upgrade fetch, the mirror walk included. */
export const AVIF_UPGRADE_FETCH_MS = 5000
/** How long a source whose upgrade failed keeps its WebP without another fetch. */
export const UPGRADE_FAILED_TTL_MS = 60 * 60 * 1000
const FAILED_MAX_KEYS = 10000

const inFlight = new Set<string>()
const failedUntil = new Map<string, number>()

/** Claims the upgrade fetch of a source. False: do not fetch, serve the WebP. */
export function beginUpgradeFetch(sourceKey: string): boolean {
    const until = failedUntil.get(sourceKey)
    if (until !== undefined) {
        if (until > Date.now()) { return false }
        failedUntil.delete(sourceKey)
    }
    if (inFlight.has(sourceKey) || inFlight.size >= encodeLimitStats().limit) { return false }
    inFlight.add(sourceKey)
    return true
}

/** Releases a claim; `sourceFailed` when the source itself is why there is no AVIF. */
export function endUpgradeFetch(sourceKey: string, sourceFailed: boolean) {
    inFlight.delete(sourceKey)
    if (!sourceFailed) { return }
    failedUntil.set(sourceKey, Date.now() + UPGRADE_FAILED_TTL_MS)
    // a Map iterates in insertion order: drop the oldest past the cap
    while (failedUntil.size > FAILED_MAX_KEYS) {
        failedUntil.delete(failedUntil.keys().next().value as string)
    }
}

/** Both pictures are compared as a grid of this many cells a side. */
const COMPARE_GRID = 16
/**
 * Largest difference (0-255) a cell may show in any channel. Measured on real
 * variants: the WebP and AVIF of one picture stay under 10, different pictures
 * start around 80. That needs shrink-on-load off: it is coarser for WebP and put
 * the same pairs as far apart as 60.
 */
export const COMPARE_MAX_DIFF = 24

/** The largest cell difference between two renders of one size; Infinity when the sizes differ. */
export async function pictureDifference(a: Buffer, b: Buffer): Promise<number> {
    const [ma, mb] = await Promise.all([Sharp(a).metadata(), Sharp(b).metadata()])
    if (ma.width !== mb.width || ma.height !== mb.height) { return Infinity }
    // colour as it looks on white (the colour under a transparent pixel is noise),
    // and the transparency itself
    const grid = async (bytes: Buffer) => {
        const rgba = await Sharp(bytes)
            .toColourspace('srgb')
            .ensureAlpha()
            .resize(COMPARE_GRID, COMPARE_GRID, {fit: 'fill', fastShrinkOnLoad: false})
            .raw()
            .toBuffer()
        return Array.from(rgba, (v, i) => {
            const alpha = rgba[i - i % 4 + 3]
            return i % 4 === 3 ? alpha : v * alpha / 255 + 255 - alpha
        })
    }
    const [ga, gb] = await Promise.all([grid(a), grid(b)])
    return ga.reduce((max, v, i) => Math.max(max, Math.abs(v - gb[i])), 0)
}

/** Whether two renders of one size show the same picture. */
export async function samePicture(a: Buffer, b: Buffer): Promise<boolean> {
    return await pictureDifference(a, b) <= COMPARE_MAX_DIFF
}

/** Exposed for tests. */
export function resetUpgradeState() {
    inFlight.clear()
    failedUntil.clear()
}
