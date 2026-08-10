/**
 * Weights and numeric helpers for the quality model.
 *
 * Every magic number in the scorer lives here so tuning is a config change,
 * not a code change. The top-level attribute weights are selected by the
 * `QUALITY_PROFILE` env var (see `config.ts`); a domain that cares more about
 * freshness than provenance just picks a different profile.
 */

import type { QualityAttributes } from './types.js';

// ─── Attribute weights (must sum to 1) ───────────────────────────────────────

export type AttributeWeights = QualityAttributes;

/**
 * Named weight profiles. `default` is the general-purpose blend; the others
 * re-weight for domains where one attribute dominates.
 */
export const QUALITY_PROFILES: Record<string, AttributeWeights> = Object.freeze({
    default: {
        accuracy: 0.30,
        completeness: 0.20,
        timeliness: 0.15,
        consistency: 0.15,
        validity: 0.10,
        reliability: 0.10,
    },
    /** Provenance and correctness dominate — compliance-style datasets. */
    accuracy_first: {
        accuracy: 0.45,
        completeness: 0.15,
        timeliness: 0.05,
        consistency: 0.15,
        validity: 0.10,
        reliability: 0.10,
    },
    /** Stale data is near-worthless — pricing, availability, live listings. */
    freshness_first: {
        accuracy: 0.25,
        completeness: 0.15,
        timeliness: 0.35,
        consistency: 0.10,
        validity: 0.10,
        reliability: 0.05,
    },
});

export const DEFAULT_PROFILE = 'default';

/** Resolves a profile name to its weights, falling back to `default`. */
export function attributeWeights(profile?: string): AttributeWeights {
    return QUALITY_PROFILES[profile ?? DEFAULT_PROFILE] ?? QUALITY_PROFILES[DEFAULT_PROFILE]!;
}

// ─── Per-attribute factor weights ────────────────────────────────────────────

/** Accuracy factor weights. Unavailable factors are dropped and the rest renormalised. */
export const ACCURACY_FACTOR_WEIGHTS = Object.freeze({
    sourceTrust: 0.30,
    consensus: 0.25,
    humanVerification: 0.20,
    extractionConfidence: 0.15,
    historicalAccuracy: 0.10,
});

/** Required fields matter more than optional ones, but optional coverage still counts. */
export const COMPLETENESS_WEIGHTS = Object.freeze({
    required: 0.7,
    optional: 0.3,
});

/** Consistency splits between agreeing with other sources and not contradicting itself. */
export const CONSISTENCY_WEIGHTS = Object.freeze({
    crossSource: 0.6,
    internalRules: 0.4,
});

/** Accuracy boost applied per reviewer role on approval (0–100). */
export const REVIEW_BOOST: Record<string, number> = Object.freeze({
    operator: 90,
    senior: 96,
    admin: 100,
});

/** Boost for a record a reviewer corrected rather than merely accepted. */
export const REVIEW_EDITED_BOOST = 92;

/** Fallback when a role is approved but unrecognised/absent. */
export const REVIEW_DEFAULT_BOOST = 88;

/**
 * Score used when an attribute has no evidence either way. Deliberately below
 * the midpoint: unknown quality should not outrank measured quality.
 */
export const NEUTRAL_SCORE = 70;

/** Timeliness never decays fully to zero — very old data is weak, not worthless. */
export const TIMELINESS_FLOOR = 5;

// ─── Numeric helpers ─────────────────────────────────────────────────────────

/** Clamps `value` into [min, max]. */
export function clamp(value: number, min = 0, max = 100): number {
    if (!Number.isFinite(value)) return min;
    return Math.min(max, Math.max(min, value));
}

/** Rounds to `decimals` places, avoiding float dust like 6.800000000000001. */
export function round(value: number, decimals = 1): number {
    const f = 10 ** decimals;
    return Math.round(value * f) / f;
}

/**
 * Weighted average that **skips unavailable factors and renormalises** the
 * remaining weights to sum to 1.
 *
 * This is the single most important behaviour in the model. Scoring a missing
 * factor as 0 would cap every auto-ingested record (no human review, single
 * source) at ~55, compressing the range and destroying the score's ability to
 * discriminate. Absence of evidence is not evidence of poor quality.
 *
 * Returns `null` when no factor is available at all.
 */
export function weightedAverage(pairs: Array<[number | null | undefined, number]>): number | null {
    let weighted = 0;
    let totalWeight = 0;

    for (const [value, weight] of pairs) {
        if (value === null || value === undefined || !Number.isFinite(value)) continue;
        if (weight <= 0) continue;
        weighted += value * weight;
        totalWeight += weight;
    }

    if (totalWeight === 0) return null;
    return weighted / totalWeight;
}

/** `weightedAverage` with a fallback for the no-evidence case. */
export function weightedAverageOr(
    pairs: Array<[number | null | undefined, number]>,
    fallback: number,
): number {
    return weightedAverage(pairs) ?? fallback;
}

/** Safe ratio helper: `0/0` is "no denominator", not NaN. */
export function ratio(numerator: number, denominator: number): number | null {
    if (!Number.isFinite(denominator) || denominator <= 0) return null;
    return clamp((numerator / denominator) * 100);
}
