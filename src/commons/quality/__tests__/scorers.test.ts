import { describe, it, expect } from 'vitest';
import { scoreAccuracy, humanVerificationScore } from '../scorers/accuracy.js';
import { scoreCompleteness } from '../scorers/completeness.js';
import { scoreTimeliness, ageHoursSince } from '../scorers/timeliness.js';
import { scoreConsistency } from '../scorers/consistency.js';
import { scoreValidity } from '../scorers/validity.js';
import { scoreReliability } from '../scorers/reliability.js';
import { weightedAverage, ACCURACY_FACTOR_WEIGHTS, NEUTRAL_SCORE } from '../weights.js';
import { resolveSourceProfile } from '../tier_defaults.js';
import type { QualityFactors, SourceProfile } from '../types.js';

const govSource: SourceProfile = {
    sourceTrust: 98,
    reliability: 97,
    authority: 100,
    independent: true,
    refreshIntervalHours: 24,
    tier: 'paid_official',
};

function factors(overrides: Partial<QualityFactors> = {}): QualityFactors {
    return {
        source: govSource,
        completeness: { requiredPresent: 3, requiredTotal: 3, optionalPresent: 5, optionalTotal: 10 },
        validity: { rulesPassed: 10, rulesTotal: 10, hardFailures: [] },
        internalConsistency: { rulesPassed: 2, rulesTotal: 2 },
        ageHours: 0,
        ...overrides,
    };
}

// ─── weightedAverage: the renormalisation contract ───────────────────────────

describe('weightedAverage', () => {
    it('renormalises around unavailable factors instead of scoring them zero', () => {
        // Only two of five accuracy factors available; result must be their
        // weighted mean, NOT their contribution to a 1.0 denominator.
        const result = weightedAverage([
            [80, 0.30],
            [null, 0.25],
            [undefined, 0.20],
            [null, 0.15],
            [60, 0.10],
        ]);
        // (80*0.3 + 60*0.1) / 0.4 = 30/0.4 = 75
        expect(result).toBe(75);
    });

    it('returns null when nothing is available', () => {
        expect(weightedAverage([[null, 0.5], [undefined, 0.5]])).toBeNull();
    });

    it('ignores non-finite values and non-positive weights', () => {
        expect(weightedAverage([[NaN, 0.5], [50, 0.5]])).toBe(50);
        expect(weightedAverage([[100, 0], [50, 1]])).toBe(50);
    });
});

// ─── Accuracy ────────────────────────────────────────────────────────────────

describe('humanVerificationScore', () => {
    it('is null for an unreviewed record so the factor renormalises away', () => {
        expect(humanVerificationScore(undefined)).toBeNull();
        expect(humanVerificationScore({ state: 'unreviewed' })).toBeNull();
    });

    it('rises with reviewer seniority', () => {
        const operator = humanVerificationScore({ state: 'approved', reviewerRole: 'operator' })!;
        const senior = humanVerificationScore({ state: 'approved', reviewerRole: 'senior' })!;
        const admin = humanVerificationScore({ state: 'approved', reviewerRole: 'admin' })!;
        expect(operator).toBeLessThan(senior);
        expect(senior).toBeLessThan(admin);
        expect(admin).toBe(100);
    });

    it('scales the boost by self-reported reviewer confidence', () => {
        const full = humanVerificationScore({ state: 'approved', reviewerRole: 'admin' })!;
        const half = humanVerificationScore({ state: 'approved', reviewerRole: 'admin', reviewerConfidence: 0.5 })!;
        expect(half).toBeLessThan(full);
        expect(half).toBeGreaterThan(NEUTRAL_SCORE);
    });

    it('scores a rejected record at zero — a human said it is wrong', () => {
        expect(humanVerificationScore({ state: 'rejected' })).toBe(0);
    });
});

describe('scoreAccuracy', () => {
    it('reproduces the reference worked example (~93)', () => {
        // Government API 98, human approved 100, AI extraction confidence 0.91,
        // strong cross-source agreement, historical performance 97.
        const score = scoreAccuracy(factors({
            source: govSource,
            review: { state: 'approved', reviewerRole: 'admin' },
            extractionConfidence: 0.91,
            consensus: { agreement: 90, sourceCount: 2, independentSourceCount: 2 },
            historicalAccuracy: 97,
        }));
        expect(score).toBeGreaterThan(90);
        expect(score).toBeLessThan(97);
    });

    it('does NOT cap an auto-ingested single-source record', () => {
        // No review, no consensus, no extraction step. The naive
        // score-missing-as-zero model would floor this at 0.3*98 + 0.1*97 ≈ 39.
        const naiveFloor =
            govSource.sourceTrust * ACCURACY_FACTOR_WEIGHTS.sourceTrust +
            govSource.reliability * ACCURACY_FACTOR_WEIGHTS.historicalAccuracy;

        const score = scoreAccuracy(factors());

        expect(naiveFloor).toBeLessThan(45);
        expect(score).toBeGreaterThan(naiveFloor);
        expect(score).toBeGreaterThan(95);
    });

    it('reproduces the auto → reviewed → senior progression', () => {
        const base = factors({
            source: resolveSourceProfile({ source: 7, tier: 'free_structured' }),
            extractionConfidence: 0.8,
        });
        const auto = scoreAccuracy(base);
        const reviewed = scoreAccuracy({ ...base, review: { state: 'approved', reviewerRole: 'operator' } });
        const senior = scoreAccuracy({ ...base, review: { state: 'approved', reviewerRole: 'senior' } });

        expect(auto).toBeLessThan(reviewed);
        expect(reviewed).toBeLessThan(senior);
    });

    it('penalises a rejected record', () => {
        const rejected = scoreAccuracy(factors({ review: { state: 'rejected' } }));
        expect(rejected).toBeLessThan(scoreAccuracy(factors()));
    });

    it('falls back to source reliability when historical accuracy is unknown', () => {
        const withFallback = scoreAccuracy(factors());
        const explicit = scoreAccuracy(factors({ historicalAccuracy: govSource.reliability }));
        expect(withFallback).toBe(explicit);
    });
});

// ─── Completeness ────────────────────────────────────────────────────────────

describe('scoreCompleteness', () => {
    it('scores 90 for 18 of 20 required fields with full optional coverage', () => {
        // 0.7 * 90 + 0.3 * 100 = 93; required-only view is the reference 90.
        expect(scoreCompleteness({
            requiredPresent: 18, requiredTotal: 20, optionalPresent: 0, optionalTotal: 0,
        })).toBe(90);
    });

    it('weights required fields above optional ones', () => {
        const requiredHeavy = scoreCompleteness({
            requiredPresent: 4, requiredTotal: 4, optionalPresent: 0, optionalTotal: 10,
        });
        const optionalHeavy = scoreCompleteness({
            requiredPresent: 0, requiredTotal: 4, optionalPresent: 10, optionalTotal: 10,
        });
        expect(requiredHeavy).toBe(70);
        expect(optionalHeavy).toBe(30);
    });

    it('is neutral when nothing is expected at all', () => {
        expect(scoreCompleteness({
            requiredPresent: 0, requiredTotal: 0, optionalPresent: 0, optionalTotal: 0,
        })).toBe(NEUTRAL_SCORE);
    });
});

// ─── Timeliness ──────────────────────────────────────────────────────────────

describe('scoreTimeliness', () => {
    it('decays on a half-life of the source refresh window', () => {
        expect(scoreTimeliness(0, 24)).toBe(100);
        expect(Math.round(scoreTimeliness(12, 24))).toBe(71);
        expect(scoreTimeliness(24, 24)).toBe(50);
        expect(Math.round(scoreTimeliness(72, 24))).toBe(13);
    });

    it('scales with the source refresh interval', () => {
        // 24h is fresh for a film catalogue, stale for a live pricing feed.
        expect(scoreTimeliness(24, 168)).toBeGreaterThan(scoreTimeliness(24, 6));
    });

    it('floors rather than reaching zero', () => {
        expect(scoreTimeliness(24 * 365, 24)).toBeGreaterThan(0);
        expect(scoreTimeliness(24 * 365, 24)).toBeLessThan(10);
    });

    it('is neutral for an unknown age rather than a penalty', () => {
        expect(scoreTimeliness(null, 24)).toBe(NEUTRAL_SCORE);
        expect(scoreTimeliness(undefined, 24)).toBe(NEUTRAL_SCORE);
    });
});

describe('ageHoursSince', () => {
    it('computes hours from a Date, string or epoch', () => {
        const now = Date.UTC(2026, 0, 2, 0, 0, 0);
        const twelveHoursAgo = new Date(Date.UTC(2026, 0, 1, 12, 0, 0));
        expect(ageHoursSince(twelveHoursAgo, now)).toBe(12);
        expect(ageHoursSince(twelveHoursAgo.toISOString(), now)).toBe(12);
        expect(ageHoursSince(twelveHoursAgo.getTime(), now)).toBe(12);
    });

    it('returns null for a missing or unparseable timestamp', () => {
        expect(ageHoursSince(null)).toBeNull();
        expect(ageHoursSince('not a date')).toBeNull();
    });
});

// ─── Consistency ─────────────────────────────────────────────────────────────

describe('scoreConsistency', () => {
    it('reproduces the reference 2-of-3 agreement example', () => {
        // Two sources report G12345, one reports G12346 → ~66% agreement.
        const score = scoreConsistency(
            { agreement: 66, sourceCount: 3, independentSourceCount: 3 },
            { rulesPassed: 4, rulesTotal: 4 },
        );
        // 0.6 * 66 + 0.4 * 100 = 79.6
        expect(score).toBeCloseTo(79.6, 1);
    });

    it('does not treat a single source as an inconsistency', () => {
        const single = scoreConsistency(null, { rulesPassed: 4, rulesTotal: 4 });
        expect(single).toBe(100);
    });

    it('penalises internal contradictions', () => {
        expect(scoreConsistency(null, { rulesPassed: 1, rulesTotal: 4 })).toBe(25);
    });
});

// ─── Validity ────────────────────────────────────────────────────────────────

describe('scoreValidity', () => {
    it('zeroes the attribute on a hard failure, per the reference DOB example', () => {
        expect(scoreValidity({ rulesPassed: 19, rulesTotal: 20, hardFailures: ['future:date_of_birth'] })).toBe(0);
    });

    it('scores the pass ratio otherwise', () => {
        expect(scoreValidity({ rulesPassed: 9, rulesTotal: 10, hardFailures: [] })).toBe(90);
    });

    it('is neutral when there are no rules to check', () => {
        expect(scoreValidity({ rulesPassed: 0, rulesTotal: 0, hardFailures: [] })).toBe(NEUTRAL_SCORE);
    });
});

// ─── Reliability ─────────────────────────────────────────────────────────────

describe('scoreReliability', () => {
    it('reads the declared source reliability by default', () => {
        expect(scoreReliability(govSource)).toBe(97);
    });

    it('discounts by an observed failure rate when one is supplied', () => {
        expect(scoreReliability(govSource, 0.5)).toBeCloseTo(48.5, 1);
        expect(scoreReliability(govSource, 0)).toBe(97);
    });

    it('ignores a non-numeric failure rate', () => {
        expect(scoreReliability(govSource, null)).toBe(97);
    });
});
