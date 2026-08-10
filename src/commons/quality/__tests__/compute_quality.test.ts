import { describe, it, expect } from 'vitest';
import { computeQuality, toLegacyTrustScore, overallOf } from '../compute_quality.js';
import { resolveSourceProfile, isKnownTier } from '../tier_defaults.js';
import { QUALITY_VERSION } from '../types.js';
import { attributeWeights, QUALITY_PROFILES } from '../weights.js';
import type { QualityFactors } from '../types.js';

function factors(overrides: Partial<QualityFactors> = {}): QualityFactors {
    return {
        source: resolveSourceProfile({ source: 7, tier: 'free_structured' }),
        completeness: { requiredPresent: 3, requiredTotal: 3, optionalPresent: 6, optionalTotal: 10 },
        validity: { rulesPassed: 9, rulesTotal: 10, hardFailures: [] },
        internalConsistency: { rulesPassed: 3, rulesTotal: 3 },
        ageHours: 1,
        ...overrides,
    };
}

describe('computeQuality', () => {
    it('returns all six attributes plus a weighted overall', () => {
        const q = computeQuality(factors());

        for (const key of ['accuracy', 'completeness', 'timeliness', 'consistency', 'validity', 'reliability', 'overall'] as const) {
            expect(q[key]).toBeGreaterThanOrEqual(0);
            expect(q[key]).toBeLessThanOrEqual(100);
        }
        expect(q.version).toBe(QUALITY_VERSION);
        expect(q.computedAt).toBeInstanceOf(Date);
    });

    it('composes overall from the profile weights', () => {
        const q = computeQuality(factors());
        const w = attributeWeights();
        const expected =
            q.accuracy * w.accuracy +
            q.completeness * w.completeness +
            q.timeliness * w.timeliness +
            q.consistency * w.consistency +
            q.validity * w.validity +
            q.reliability * w.reliability;
        expect(q.overall).toBeCloseTo(expected, 0);
    });

    it('every named profile has weights summing to 1', () => {
        for (const [name, w] of Object.entries(QUALITY_PROFILES)) {
            const sum = w.accuracy + w.completeness + w.timeliness + w.consistency + w.validity + w.reliability;
            expect(sum, `profile ${name}`).toBeCloseTo(1, 6);
        }
    });

    it('re-weights per profile — freshness_first punishes stale data harder', () => {
        const stale = factors({ ageHours: 24 * 30 });
        const balanced = computeQuality(stale, { profile: 'default' });
        const freshnessFirst = computeQuality(stale, { profile: 'freshness_first' });
        expect(freshnessFirst.overall).toBeLessThan(balanced.overall);
    });

    it('falls back to the default profile for an unknown name', () => {
        const a = computeQuality(factors(), { profile: 'nonsense' });
        const b = computeQuality(factors(), { profile: 'default' });
        expect(a.overall).toBe(b.overall);
    });

    it('rises when a human approves the record', () => {
        const auto = computeQuality(factors());
        const reviewed = computeQuality(factors({ review: { state: 'approved', reviewerRole: 'senior' } }));
        expect(reviewed.overall).toBeGreaterThan(auto.overall);
        expect(reviewed.accuracy).toBeGreaterThan(auto.accuracy);
    });

    it('rises when a second independent source corroborates', () => {
        const alone = computeQuality(factors());
        const corroborated = computeQuality(factors({
            consensus: { agreement: 95, sourceCount: 2, independentSourceCount: 2 },
        }));
        expect(corroborated.overall).toBeGreaterThan(alone.overall);
    });

    it('collapses validity on a hard failure without zeroing everything else', () => {
        const q = computeQuality(factors({
            validity: { rulesPassed: 9, rulesTotal: 10, hardFailures: ['future:date_of_birth'] },
        }));
        expect(q.validity).toBe(0);
        expect(q.accuracy).toBeGreaterThan(0);
        expect(q.overall).toBeGreaterThan(0);
    });

    it('publishes the inputs for explainability', () => {
        const q = computeQuality(factors({
            review: { state: 'approved', reviewerRole: 'operator' },
            extractionConfidence: 0.85,
            consensus: { agreement: 80, sourceCount: 2, independentSourceCount: 1 },
        }));

        expect(q.factors['sourceTier']).toBe('free_structured');
        expect(q.factors['reviewState']).toBe('approved');
        expect(q.factors['reviewerRole']).toBe('operator');
        expect(q.factors['extractionConfidence']).toBe(0.85);
        expect(q.factors['consensus']).toBe(80);
        expect(q.factors['sourceCount']).toBe(2);
        expect(q.factors['requiredFieldsTotal']).toBe(3);
        expect(q.factors['hardFailures']).toEqual([]);
    });

    it('is deterministic given an injected clock', () => {
        const now = new Date('2026-01-01T00:00:00Z');
        const a = computeQuality(factors(), { now });
        const b = computeQuality(factors(), { now });
        expect(a).toEqual(b);
    });
});

// ─── Legacy bridge ───────────────────────────────────────────────────────────

describe('toLegacyTrustScore', () => {
    it('maps a 0–100 overall onto the legacy 0–10 column', () => {
        expect(toLegacyTrustScore(0)).toBe(0);
        expect(toLegacyTrustScore(68)).toBe(6.8);
        expect(toLegacyTrustScore(100)).toBe(10);
    });

    it('never exceeds the Mongo max of 10', () => {
        expect(toLegacyTrustScore(1000)).toBe(10);
    });
});

describe('overallOf', () => {
    it('prefers the quality subdocument', () => {
        expect(overallOf({ quality: { overall: 82 }, trustScore: 5 })).toBe(82);
    });

    it('scales the legacy trustScore for pre-migration documents', () => {
        expect(overallOf({ trustScore: 6.8 })).toBeCloseTo(68, 5);
    });

    it('returns 0 when a document carries neither', () => {
        expect(overallOf({})).toBe(0);
    });
});

// ─── Source profiles ─────────────────────────────────────────────────────────

describe('resolveSourceProfile', () => {
    it('fills every field from the tier when the manifest declares only a tier', () => {
        const p = resolveSourceProfile({ tier: 'paid_official' });
        expect(p.sourceTrust).toBe(95);
        expect(p.reliability).toBe(97);
        expect(p.authority).toBe(100);
        expect(p.independent).toBe(true);
        expect(p.refreshIntervalHours).toBe(24);
    });

    it('scales the legacy 0–10 `source` up to the 0–100 scale', () => {
        expect(resolveSourceProfile({ source: 7, tier: 'free_structured' }).sourceTrust).toBe(70);
    });

    it('uses `aiEnriched` when the record went through AI extraction', () => {
        const declared = { source: 7, aiEnriched: 8, tier: 'free_structured' };
        expect(resolveSourceProfile(declared).sourceTrust).toBe(70);
        expect(resolveSourceProfile(declared, { enriched: true }).sourceTrust).toBe(80);
    });

    it('preserves the declared tier rather than overwriting it with ai_enriched', () => {
        const p = resolveSourceProfile({ source: 7, tier: 'free_structured' }, { enriched: true });
        expect(p.tier).toBe('free_structured');
    });

    it('honours explicit 0–100 overrides', () => {
        const p = resolveSourceProfile({
            tier: 'scraped', reliability: 90, authority: 70, independent: true, refreshIntervalHours: 6,
        });
        expect(p.reliability).toBe(90);
        expect(p.authority).toBe(70);
        expect(p.independent).toBe(true);
        expect(p.refreshIntervalHours).toBe(6);
    });

    it('falls back safely for an unknown or missing tier', () => {
        const p = resolveSourceProfile({ tier: 'not_a_tier' });
        expect(p.sourceTrust).toBe(40);
        expect(p.tier).toBe('not_a_tier');
        expect(resolveSourceProfile(undefined).sourceTrust).toBe(40);
    });

    it('recognises every tier actually used by the bundled plugins', () => {
        for (const tier of ['free_structured', 'paid_structured', 'paid_community']) {
            expect(isKnownTier(tier), tier).toBe(true);
        }
    });
});
