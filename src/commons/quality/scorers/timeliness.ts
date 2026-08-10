/**
 * Timeliness — how fresh the record is relative to how fast its source changes.
 *
 *   timeliness = 100 × 0.5 ^ (ageHours / refreshIntervalHours)
 *
 * Half-life decay against the source's expected refresh window, so "24 hours
 * old" means something different for a live pricing feed than for a film
 * catalogue. For a 24h window this yields ~100 at <1h, 71 at 12h, 50 at 24h,
 * 12 at 72h — tracking the reference table without a lookup table's cliffs.
 *
 * Floored at {@link TIMELINESS_FLOOR}: very old data is weak, not worthless.
 */

import { NEUTRAL_SCORE, TIMELINESS_FLOOR, clamp } from '../weights.js';

export function scoreTimeliness(
    ageHours: number | null | undefined,
    refreshIntervalHours: number,
): number {
    // Unknown age (pre-timestamp records) is neutral, not a penalty.
    if (ageHours === null || ageHours === undefined || !Number.isFinite(ageHours)) {
        return NEUTRAL_SCORE;
    }

    const halfLife = refreshIntervalHours > 0 ? refreshIntervalHours : 24;
    const age = Math.max(0, ageHours);
    const decayed = 100 * Math.pow(0.5, age / halfLife);

    return clamp(Math.max(TIMELINESS_FLOOR, decayed));
}

/** Age in hours between `fetchedAt` and now. `null` when the timestamp is unusable. */
export function ageHoursSince(fetchedAt: Date | string | number | null | undefined, now = Date.now()): number | null {
    if (fetchedAt === null || fetchedAt === undefined) return null;
    const ms = fetchedAt instanceof Date ? fetchedAt.getTime() : new Date(fetchedAt).getTime();
    if (!Number.isFinite(ms)) return null;
    return Math.max(0, (now - ms) / 3_600_000);
}
