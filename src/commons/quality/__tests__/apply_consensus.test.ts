import { describe, it, expect, vi } from 'vitest';
import { rescoreWithConsensus, applyConsensusToDocs, applyConsensusToDb } from '../apply_consensus.js';
import { computeQuality, toLegacyTrustScore } from '../compute_quality.js';
import { resolveSourceProfile } from '../tier_defaults.js';
import type { ConsensusSignal, QualityFactors } from '../types.js';

vi.mock('../../utils/logger.js', () => ({
    default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const NOW = new Date('2026-01-01T00:00:00Z');

function baseFactors(): QualityFactors {
    return {
        source: resolveSourceProfile({ source: 7, tier: 'free_structured', authority: 55, independent: true }),
        completeness: { requiredPresent: 3, requiredTotal: 3, optionalPresent: 5, optionalTotal: 10 },
        validity: { rulesPassed: 9, rulesTotal: 10, hardFailures: [] },
        // Deliberately imperfect: with a flawless internal record, corroboration
        // at 95% would correctly pull consistency DOWN from 100, which makes for
        // a misleading fixture.
        internalConsistency: { rulesPassed: 3, rulesTotal: 4 },
        ageHours: 2,
        extractionConfidence: 0.9,
    };
}

/** A record as a worker would have written it: scored with consensus unknown. */
function writtenDoc(id: string) {
    const quality = computeQuality({ ...baseFactors(), consensus: null }, { now: NOW });
    return { id, quality, trustScore: toLegacyTrustScore(quality.overall) };
}

const agreed: ConsensusSignal = { agreement: 95, sourceCount: 2, independentSourceCount: 2 };
const disagreed: ConsensusSignal = { agreement: 20, sourceCount: 2, independentSourceCount: 2 };

describe('rescoreWithConsensus', () => {
    it('reconstructs the scoring inputs from the stored factors blob', () => {
        const doc = writtenDoc('a');
        const rescored = rescoreWithConsensus(doc.quality, agreed)!;

        // Every attribute that does not depend on consensus must be unchanged —
        // the reconstruction has to be faithful, not approximate.
        expect(rescored.completeness).toBe(doc.quality.completeness);
        expect(rescored.timeliness).toBe(doc.quality.timeliness);
        expect(rescored.validity).toBe(doc.quality.validity);
        expect(rescored.reliability).toBe(doc.quality.reliability);
    });

    it('raises accuracy and consistency when sources corroborate', () => {
        const doc = writtenDoc('a');
        const rescored = rescoreWithConsensus(doc.quality, agreed)!;

        expect(rescored.accuracy).toBeGreaterThan(doc.quality.accuracy);
        expect(rescored.consistency).toBeGreaterThan(doc.quality.consistency);
        expect(rescored.overall).toBeGreaterThan(doc.quality.overall);
    });

    it('lowers the score when sources contradict each other', () => {
        const doc = writtenDoc('a');
        const rescored = rescoreWithConsensus(doc.quality, disagreed)!;

        expect(rescored.accuracy).toBeLessThan(doc.quality.accuracy);
        expect(rescored.overall).toBeLessThan(doc.quality.overall);
    });

    it('preserves a human review through the re-score', () => {
        const quality = computeQuality(
            { ...baseFactors(), consensus: null, review: { state: 'approved', reviewerRole: 'senior' } },
            { now: NOW },
        );
        const rescored = rescoreWithConsensus(quality, agreed)!;
        expect(rescored.factors['reviewState']).toBe('approved');
        expect(rescored.factors['reviewerRole']).toBe('senior');
    });

    it('returns null for a document with no stored factors', () => {
        expect(rescoreWithConsensus(undefined, agreed)).toBeNull();
        expect(rescoreWithConsensus({}, agreed)).toBeNull();
    });
});

describe('applyConsensusToDocs', () => {
    it('updates both the quality subdocument and the legacy trustScore', () => {
        const docs = [writtenDoc('a')];
        const before = docs[0]!.quality.overall;

        applyConsensusToDocs(docs, new Map([['a', agreed]]));

        expect(docs[0]!.quality.overall).toBeGreaterThan(before);
        expect(docs[0]!.trustScore).toBe(toLegacyTrustScore(docs[0]!.quality.overall));
    });

    it('leaves single-sourced records untouched', () => {
        const docs = [writtenDoc('a')];
        const before = { ...docs[0]!.quality };

        applyConsensusToDocs(docs, new Map([
            ['a', { agreement: null, sourceCount: 1, independentSourceCount: 1 }],
        ]));

        expect(docs[0]!.quality.overall).toBe(before.overall);
    });

    it('leaves records absent from the signal map untouched', () => {
        const docs = [writtenDoc('a'), writtenDoc('b')];
        const bBefore = docs[1]!.quality.overall;

        applyConsensusToDocs(docs, new Map([['a', agreed]]));

        expect(docs[0]!.quality.overall).not.toBe(bBefore);
        expect(docs[1]!.quality.overall).toBe(bBefore);
    });
});

describe('applyConsensusToDb', () => {
    function fakeModel(docs: Array<{ id: string; quality: unknown }>) {
        const bulkWrite = vi.fn().mockResolvedValue({ modifiedCount: docs.length });
        return {
            model: {
                find: () => ({ lean: () => ({ exec: () => Promise.resolve(docs) }) }),
                bulkWrite,
            } as never,
            bulkWrite,
        };
    }

    it('issues one bulk update covering the corroborated records', async () => {
        const doc = writtenDoc('a');
        const { model, bulkWrite } = fakeModel([doc]);

        const updated = await applyConsensusToDb(model, new Map([['a', agreed]]));

        expect(updated).toBe(1);
        expect(bulkWrite).toHaveBeenCalledTimes(1);

        const ops = bulkWrite.mock.calls[0]![0] as Array<{ updateOne: { filter: { id: string }; update: { $set: Record<string, unknown> } } }>;
        expect(ops).toHaveLength(1);
        expect(ops[0]!.updateOne.filter).toEqual({ id: 'a' });
        expect(ops[0]!.updateOne.update.$set['trustScore']).toBeDefined();
    });

    it('skips the round trip entirely when nothing was corroborated', async () => {
        const { model, bulkWrite } = fakeModel([]);

        const updated = await applyConsensusToDb(model, new Map([
            ['a', { agreement: null, sourceCount: 1, independentSourceCount: 1 }],
        ]));

        expect(updated).toBe(0);
        expect(bulkWrite).not.toHaveBeenCalled();
    });

    it('degrades rather than throwing when the write fails', async () => {
        const model = {
            find: () => ({ lean: () => ({ exec: () => Promise.reject(new Error('mongo down')) }) }),
            bulkWrite: vi.fn(),
        } as never;

        await expect(applyConsensusToDb(model, new Map([['a', agreed]]))).resolves.toBe(0);
    });
});
