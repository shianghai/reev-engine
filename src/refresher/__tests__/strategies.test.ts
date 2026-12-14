import { describe, it, expect } from 'vitest';
import { strategyChain, resolveStrategy } from '../strategies.js';
import { buildStaleQuery, backoffMs, BACKOFF_MAX_MS } from '../schedule.js';

const detailEndpoint = { detail: { path: '/m/{id}', idFrom: 'url' } };
const aiManifest = { behavior: { type: 'ai_enriched' as const } };
const stdManifest = { behavior: { type: 'standard' as const } };

describe('strategy selection', () => {
    it('prefers the detail endpoint when the plugin declares one', () => {
        expect(resolveStrategy({ url: 'https://x' }, stdManifest, detailEndpoint)).toBe('detail');
        expect(strategyChain({ url: 'https://x' }, aiManifest, detailEndpoint)).toEqual(['detail', 'recrawl', 'search']);
    });

    it('recrawls ai_enriched sources that have a url', () => {
        expect(resolveStrategy({ url: 'https://x' }, aiManifest, {})).toBe('recrawl');
    });

    it('falls back to a phrase re-search', () => {
        expect(resolveStrategy({ url: 'https://x' }, stdManifest, {})).toBe('search');
        expect(resolveStrategy({}, aiManifest, {})).toBe('search');
        expect(strategyChain({}, undefined, undefined)).toEqual(['search']);
    });
});

describe('buildStaleQuery', () => {
    const now = new Date('2026-01-10T00:00:00Z');

    it('selects the source, an aged fetchedAt and unparked entities', () => {
        const q = buildStaleQuery('TMDB', 168, now) as {
            sourceName: string;
            fetchedAt: { $lt: Date };
            $or: unknown[];
        };
        expect(q.sourceName).toBe('TMDB');
        expect(q.fetchedAt.$lt.toISOString()).toBe('2026-01-03T00:00:00.000Z');
        expect(q.$or).toEqual([
            { nextRefreshAt: { $exists: false } },
            { nextRefreshAt: null },
            { nextRefreshAt: { $lte: now } },
        ]);
    });
});

describe('backoffMs', () => {
    it('doubles from 5 minutes', () => {
        expect(backoffMs(0)).toBe(0);
        expect(backoffMs(1)).toBe(5 * 60_000);
        expect(backoffMs(2)).toBe(10 * 60_000);
        expect(backoffMs(3)).toBe(20 * 60_000);
    });

    it('caps at 7 days', () => {
        expect(backoffMs(40)).toBe(BACKOFF_MAX_MS);
        expect(BACKOFF_MAX_MS).toBe(7 * 24 * 3_600_000);
    });
});
