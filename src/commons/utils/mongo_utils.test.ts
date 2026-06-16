import { describe, it, expect, vi } from 'vitest';
import { buildReevItem, computeBlendedTrustScore, constructId, destructId } from './mongo_utils.js';
import type { DbItemProps } from '../types/engine.js';

// Suppress logger output
vi.mock('./logger.js', () => ({
    default: {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
    },
}));

describe('constructId', () => {
    it('builds a JSON string from specified props', () => {
        const data = { title: 'Inception', year: 2010, director: 'Nolan' };
        const result = constructId(data, ['title', 'year']);
        expect(result).toBe(JSON.stringify({ title: 'Inception', year: 2010 }));
    });

    it('includes undefined for missing props', () => {
        const data = { title: 'Inception' };
        const result = constructId(data, ['title', 'missing']);
        const parsed = JSON.parse(result) as Record<string, unknown>;
        expect(parsed['title']).toBe('Inception');
        expect(parsed['missing']).toBeUndefined();
    });

    it('returns "{}" for empty _idProps', () => {
        expect(constructId({ a: 1 }, [])).toBe('{}');
    });
});

describe('destructId', () => {
    it('parses a JSON id string back to an object', () => {
        const id = JSON.stringify({ title: 'Inception', year: 2010 });
        expect(destructId(id)).toEqual({ title: 'Inception', year: 2010 });
    });
});

describe('computeBlendedTrustScore', () => {
    it('computes a 40/60 weighted blend', () => {
        const result = computeBlendedTrustScore(
            { source: 5, aiEnriched: 8, tier: 'verified' },
            {},
        );
        // 5 * 0.4 + 8 * 0.6 = 2 + 4.8 = 6.8
        expect(result).toBe(6.8);
    });

    it('adds relevance modifier', () => {
        const result = computeBlendedTrustScore(
            { source: 5, aiEnriched: 8, tier: 'verified' },
            { ai_relevance_score: 1.0 },
        );
        // 6.8 + (1.0 - 0.5) * 3 = 6.8 + 1.5 = 8.3
        expect(result).toBe(8.3);
    });

    it('subtracts for low quality', () => {
        const result = computeBlendedTrustScore(
            { source: 5, aiEnriched: 8, tier: 'verified' },
            { ai_content_quality: 'low' },
        );
        // 6.8 - 0.5 = 6.3
        expect(result).toBe(6.3);
    });

    it('adds for high quality', () => {
        const result = computeBlendedTrustScore(
            { source: 5, aiEnriched: 8, tier: 'verified' },
            { ai_content_quality: 'high' },
        );
        // 6.8 + 0.5 = 7.3
        expect(result).toBe(7.3);
    });

    it('clamps to 0–10 range', () => {
        // Very low
        const low = computeBlendedTrustScore(
            { source: 0, aiEnriched: 0, tier: 'unknown' },
            { ai_relevance_score: 0, ai_content_quality: 'low' },
        );
        expect(low).toBeGreaterThanOrEqual(0);

        // Very high
        const high = computeBlendedTrustScore(
            { source: 10, aiEnriched: 10, tier: 'premium' },
            { ai_relevance_score: 1.0, ai_content_quality: 'high' },
        );
        expect(high).toBeLessThanOrEqual(10);
    });

    it('falls back to source when aiEnriched is missing', () => {
        const result = computeBlendedTrustScore(
            { source: 7, tier: 'standard' } as { source: number; aiEnriched?: number; tier: string },
            {},
        );
        // 7 * 0.4 + 7 * 0.6 = 7.0
        expect(result).toBe(7);
    });
});

describe('buildReevItem', () => {
    const baseDbProps: DbItemProps = {
        searchPhrase: 'test query',
        sourceEndpoint: 'searchGoogle',
        sourceUrl: 'https://www.googleapis.com/customsearch/v1',
        sourceName: 'google',
        category: 'google',
        trustScore: { source: 5, aiEnriched: 8, tier: 'verified' },
    };

    it('uses extracted data when present', () => {
        const item = {
            _extractedData: { title: 'Inception', year: 2010 },
            _classifiedCategory: 'movie',
            _aiContext: { ai_relevance_score: 0.9, ai_content_quality: 'high' as const },
        };

        const result = buildReevItem(item, baseDbProps, ['title'], []);
        expect(result.category).toBe('movie');
        expect(result.trustTier).toBe('ai_enriched');
        expect(result.schemaData['title']).toBe('Inception');
        expect(result.schemaData['_aiContext']).toBeDefined();
    });

    it('falls back to schema mapper when no extracted data', () => {
        const item = { name: 'Some result', link: 'https://example.com' };
        const mapper = [{ resultName: 'name' }, { resultLink: 'link' }];

        const result = buildReevItem(item, baseDbProps, ['name'], mapper);
        expect(result.category).toBe('google');
        expect(result.schemaData['resultName']).toBe('Some result');
        expect(result.schemaData['resultLink']).toBe('https://example.com');
    });

    it('strips trustScore from cleanDbProps', () => {
        const item = { title: 'Test' };
        const result = buildReevItem(item, baseDbProps, ['title'], []);
        expect(result.cleanDbProps).not.toHaveProperty('trustScore');
        expect(result.cleanDbProps.searchPhrase).toBe('test query');
    });
});
