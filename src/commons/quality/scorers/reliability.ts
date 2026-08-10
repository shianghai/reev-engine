/**
 * Reliability — confidence in the **source**, independent of any one record.
 *
 * v1 reads the manifest/tier value directly. The documented hook for an
 * observed failure rate is the task-error path in `ReevEngine`'s
 * `onTaskComplete`: feed a rolling (errors / attempts) ratio per source in as
 * `observedFailureRate` and it discounts the declared reliability.
 */

import type { SourceProfile } from '../types.js';
import { clamp } from '../weights.js';

export function scoreReliability(
    source: SourceProfile,
    observedFailureRate?: number | null,
): number {
    const declared = clamp(source.reliability);

    if (typeof observedFailureRate !== 'number' || !Number.isFinite(observedFailureRate)) {
        return declared;
    }

    // A source failing half its calls loses half its declared reliability.
    const failure = clamp(observedFailureRate, 0, 1);
    return clamp(declared * (1 - failure));
}
