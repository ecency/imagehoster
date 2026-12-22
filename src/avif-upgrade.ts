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
 *   we already have.
 */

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

/** Exposed for tests. */
export function resetUpgradeState() {
    inFlight.clear()
    failedUntil.clear()
}
