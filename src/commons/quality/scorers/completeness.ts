/**
 * Completeness — how much of the expected shape the record actually fills.
 *
 *   0.7 × (requiredPresent / requiredTotal) + 0.3 × (optionalPresent / optionalTotal)
 *
 * A category with no declared required fields falls back to optional coverage
 * alone rather than scoring 0.
 */

import type { CompletenessSignal } from '../types.js';
import { COMPLETENESS_WEIGHTS, NEUTRAL_SCORE, clamp, ratio, weightedAverageOr } from '../weights.js';

export function scoreCompleteness(signal: CompletenessSignal): number {
    const requiredRatio = ratio(signal.requiredPresent, signal.requiredTotal);
    const optionalRatio = ratio(signal.optionalPresent, signal.optionalTotal);

    const score = weightedAverageOr([
        [requiredRatio, COMPLETENESS_WEIGHTS.required],
        [optionalRatio, COMPLETENESS_WEIGHTS.optional],
    ], NEUTRAL_SCORE);

    return clamp(score);
}
