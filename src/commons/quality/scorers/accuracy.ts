/**
 * Accuracy — how likely the record's values are to be correct.
 *
 *   0.30 sourceTrust + 0.25 consensus + 0.20 humanVerification
 * + 0.15 extractionConfidence + 0.10 historicalAccuracy
 *
 * Factors with no evidence (unreviewed record, single source, deterministic
 * source that ran no extraction) are dropped and the remaining weights
 * renormalised — see `weightedAverage`.
 */

import type { QualityFactors, ReviewInfo } from '../types.js';
import {
    ACCURACY_FACTOR_WEIGHTS,
    REVIEW_BOOST,
    REVIEW_EDITED_BOOST,
    REVIEW_DEFAULT_BOOST,
    NEUTRAL_SCORE,
    clamp,
    weightedAverageOr,
} from '../weights.js';

/**
 * Converts a review record into an accuracy contribution, 0–100.
 *
 * Returns `null` for an unreviewed record so the factor is renormalised away
 * rather than penalising everything that simply has not been looked at yet.
 * A rejected record is scored at 0 — a human actively said it is wrong.
 */
export function humanVerificationScore(review?: ReviewInfo): number | null {
    if (!review || review.state === 'unreviewed') return null;
    if (review.state === 'rejected') return 0;

    const base = review.state === 'edited'
        ? REVIEW_EDITED_BOOST
        : (review.reviewerRole ? REVIEW_BOOST[review.reviewerRole] ?? REVIEW_DEFAULT_BOOST : REVIEW_DEFAULT_BOOST);

    // A reviewer's self-reported confidence scales the boost down from the
    // role ceiling, but never below the neutral mark — they did still look.
    const conf = review.reviewerConfidence;
    if (typeof conf === 'number' && Number.isFinite(conf)) {
        const c = clamp(conf, 0, 1);
        return clamp(NEUTRAL_SCORE + (base - NEUTRAL_SCORE) * c);
    }

    return clamp(base);
}

export function scoreAccuracy(factors: QualityFactors): number {
    const w = ACCURACY_FACTOR_WEIGHTS;

    const extraction = typeof factors.extractionConfidence === 'number'
        ? clamp(factors.extractionConfidence * 100)
        : null;

    const historical = typeof factors.historicalAccuracy === 'number'
        ? clamp(factors.historicalAccuracy)
        : factors.source.reliability;

    const score = weightedAverageOr([
        [factors.source.sourceTrust, w.sourceTrust],
        [factors.consensus?.agreement ?? null, w.consensus],
        [humanVerificationScore(factors.review), w.humanVerification],
        [extraction, w.extractionConfidence],
        [historical, w.historicalAccuracy],
    ], NEUTRAL_SCORE);

    return clamp(score);
}
