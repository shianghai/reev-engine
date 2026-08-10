/**
 * Consistency — does the record agree with other sources, and with itself?
 *
 *   0.6 × crossSourceAgreement + 0.4 × internalRuleCompliance
 *
 * A single-sourced record has no cross-source signal; that factor is dropped
 * and internal compliance carries the score. A lone source is not an
 * inconsistency.
 */

import type { ConsensusSignal, InternalConsistencySignal } from '../types.js';
import { CONSISTENCY_WEIGHTS, NEUTRAL_SCORE, clamp, ratio, weightedAverageOr } from '../weights.js';

export function scoreConsistency(
    consensus: ConsensusSignal | null | undefined,
    internal: InternalConsistencySignal,
): number {
    const internalRatio = ratio(internal.rulesPassed, internal.rulesTotal);

    const score = weightedAverageOr([
        [consensus?.agreement ?? null, CONSISTENCY_WEIGHTS.crossSource],
        [internalRatio, CONSISTENCY_WEIGHTS.internalRules],
    ], NEUTRAL_SCORE);

    return clamp(score);
}
