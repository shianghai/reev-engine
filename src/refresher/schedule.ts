/** Pure scheduling helpers for the refresher. */

const HOUR_MS = 3_600_000;
const BACKOFF_BASE_MS = 5 * 60_000;
export const BACKOFF_MAX_MS = 7 * 24 * HOUR_MS;

/**
 * Filter for entities of one source that are due a refresh: `fetchedAt` older
 * than the plugin's interval, and not parked by a claim or failure backoff.
 * Served by the `{ sourceName: 1, fetchedAt: 1 }` index.
 */
export function buildStaleQuery(sourceName: string, intervalHours: number, now: Date): Record<string, unknown> {
    const cutoff = new Date(now.getTime() - intervalHours * HOUR_MS);
    return {
        sourceName,
        fetchedAt: { $lt: cutoff },
        $or: [
            { nextRefreshAt: { $exists: false } },
            { nextRefreshAt: null },
            { nextRefreshAt: { $lte: now } },
        ],
    };
}

/** Exponential backoff after `failures` consecutive failures: 5 min, 10 min, 20 min ... capped at 7 days. */
export function backoffMs(failures: number): number {
    if (!Number.isFinite(failures) || failures <= 0) return 0;
    return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (failures - 1));
}
