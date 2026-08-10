/**
 * The quality orchestrator: {@link QualityFactors} in, {@link QualityScores} out.
 *
 * Pure — no Mongo, no network, no clock beyond an injectable `now`. That is
 * what lets all four ingest paths (persisted worker, live search, admin
 * preview, admin save) share one scorer instead of each inventing a number.
 */

import type { QualityFactors, QualityScores, ReviewInfo, ReviewState, ReviewerRole } from './types.js';
import { QUALITY_VERSION } from './types.js';
import { attributeWeights, clamp, round } from './weights.js';
import { scoreAccuracy, humanVerificationScore } from './scorers/accuracy.js';
import { scoreCompleteness } from './scorers/completeness.js';
import { scoreTimeliness } from './scorers/timeliness.js';
import { scoreConsistency } from './scorers/consistency.js';
import { scoreValidity } from './scorers/validity.js';
import { scoreReliability } from './scorers/reliability.js';

export interface ComputeQualityOptions {
    /** Named weight profile (see `QUALITY_PROFILES`). Defaults to `default`. */
    profile?: string | undefined;
    /** Rolling failure rate for the source, 0–1. Reserved hook — see `scoreReliability`. */
    observedFailureRate?: number | null | undefined;
    /** Injectable clock, for deterministic tests. */
    now?: Date;
}

export function computeQuality(
    factors: QualityFactors,
    opts: ComputeQualityOptions = {},
): QualityScores {
    const accuracy = scoreAccuracy(factors);
    const completeness = scoreCompleteness(factors.completeness);
    const timeliness = scoreTimeliness(factors.ageHours, factors.source.refreshIntervalHours);
    const consistency = scoreConsistency(factors.consensus, factors.internalConsistency);
    const validity = scoreValidity(factors.validity);
    const reliability = scoreReliability(factors.source, opts.observedFailureRate);

    const w = attributeWeights(opts.profile);
    const overall =
        accuracy * w.accuracy +
        completeness * w.completeness +
        timeliness * w.timeliness +
        consistency * w.consistency +
        validity * w.validity +
        reliability * w.reliability;

    return {
        accuracy: round(accuracy),
        completeness: round(completeness),
        timeliness: round(timeliness),
        consistency: round(consistency),
        validity: round(validity),
        reliability: round(reliability),
        overall: round(clamp(overall)),
        factors: explainFactors(factors),
        version: QUALITY_VERSION,
        computedAt: opts.now ?? new Date(),
    };
}

/**
 * Flattens the inputs into a storable, UI-renderable record so the portal can
 * answer "why did this score 74?" without recomputing anything.
 */
function explainFactors(factors: QualityFactors): Record<string, unknown> {
    return {
        sourceTrust: factors.source.sourceTrust,
        sourceTier: factors.source.tier,
        sourceAuthority: factors.source.authority,
        sourceIndependent: factors.source.independent,
        sourceReliability: factors.source.reliability,
        refreshIntervalHours: factors.source.refreshIntervalHours,
        historicalAccuracy: factors.historicalAccuracy ?? factors.source.reliability,

        consensus: factors.consensus?.agreement ?? null,
        sourceCount: factors.consensus?.sourceCount ?? 1,
        independentSourceCount: factors.consensus?.independentSourceCount ?? null,

        reviewState: factors.review?.state ?? 'unreviewed',
        reviewerRole: factors.review?.reviewerRole ?? null,
        humanVerification: humanVerificationScore(factors.review),

        extractionConfidence: factors.extractionConfidence ?? null,

        requiredFieldsPresent: factors.completeness.requiredPresent,
        requiredFieldsTotal: factors.completeness.requiredTotal,
        optionalFieldsPresent: factors.completeness.optionalPresent,
        optionalFieldsTotal: factors.completeness.optionalTotal,

        validationRulesPassed: factors.validity.rulesPassed,
        validationRulesTotal: factors.validity.rulesTotal,
        hardFailures: factors.validity.hardFailures,

        internalRulesPassed: factors.internalConsistency.rulesPassed,
        internalRulesTotal: factors.internalConsistency.rulesTotal,

        ageHours: factors.ageHours ?? null,
    };
}

// ─── Re-scoring ──────────────────────────────────────────────────────────────

function num(v: unknown, fallback: number): number {
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function maybeNum(v: unknown): number | null {
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

const REVIEW_STATES: ReviewState[] = ['unreviewed', 'approved', 'rejected', 'edited'];
const REVIEWER_ROLES: ReviewerRole[] = ['operator', 'senior', 'admin'];

function reviewFromExplain(explain: Record<string, unknown>): ReviewInfo {
    const state = explain['reviewState'];
    const role = explain['reviewerRole'];

    return {
        state: REVIEW_STATES.includes(state as ReviewState) ? state as ReviewState : 'unreviewed',
        ...(REVIEWER_ROLES.includes(role as ReviewerRole) ? { reviewerRole: role as ReviewerRole } : {}),
    };
}

/**
 * Rebuilds {@link QualityFactors} from a stored `quality.factors` blob.
 *
 * This is what makes the consensus second pass cheap: a worker scores a record
 * with `consensus: null` at write time, and once every source has reported the
 * engine reconstructs the inputs from the document itself and re-scores — no
 * re-fetch, no re-extraction, no re-validation.
 */
export function factorsFromExplain(
    explain: Record<string, unknown>,
    overrides: Partial<QualityFactors> = {},
): QualityFactors {
    const reliability = num(explain['sourceReliability'], 50);

    return {
        source: {
            sourceTrust: num(explain['sourceTrust'], 40),
            reliability,
            authority: num(explain['sourceAuthority'], 20),
            independent: explain['sourceIndependent'] === true,
            refreshIntervalHours: num(explain['refreshIntervalHours'], 24),
            tier: typeof explain['sourceTier'] === 'string' ? explain['sourceTier'] : 'unknown',
        },
        review: reviewFromExplain(explain),
        extractionConfidence: maybeNum(explain['extractionConfidence']),
        consensus: null,
        completeness: {
            requiredPresent: num(explain['requiredFieldsPresent'], 0),
            requiredTotal: num(explain['requiredFieldsTotal'], 0),
            optionalPresent: num(explain['optionalFieldsPresent'], 0),
            optionalTotal: num(explain['optionalFieldsTotal'], 0),
        },
        validity: {
            rulesPassed: num(explain['validationRulesPassed'], 0),
            rulesTotal: num(explain['validationRulesTotal'], 0),
            hardFailures: Array.isArray(explain['hardFailures']) ? explain['hardFailures'] as string[] : [],
        },
        internalConsistency: {
            rulesPassed: num(explain['internalRulesPassed'], 0),
            rulesTotal: num(explain['internalRulesTotal'], 0),
        },
        ageHours: maybeNum(explain['ageHours']),
        historicalAccuracy: maybeNum(explain['historicalAccuracy']) ?? reliability,
        ...overrides,
    };
}

/**
 * Back-compat bridge: the legacy 0–10 `trustScore` column is now derived from
 * `quality.overall` so existing indexes, admin filters and the Mongo
 * `max: 10` validator keep working untouched.
 */
export function toLegacyTrustScore(overall: number): number {
    return round(clamp(overall) / 10, 1);
}

/**
 * Reads an overall score off a record that may predate the quality model.
 * Old documents carry only `trustScore` (0–10); scale it back up.
 */
export function overallOf(item: {
    quality?: { overall?: number } | null;
    trustScore?: number | null;
}): number {
    const overall = item.quality?.overall;
    if (typeof overall === 'number' && Number.isFinite(overall)) return overall;
    if (typeof item.trustScore === 'number' && Number.isFinite(item.trustScore)) {
        return clamp(item.trustScore * 10);
    }
    return 0;
}
