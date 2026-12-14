import { describe, it, expect, vi } from 'vitest';
import { persistBatch, buildRefreshSet, type EntityDoc } from '../entity_repository.js';

vi.mock('../../utils/logger.js', () => ({
    default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

/** Minimal stand-in for the mongoose model: a canned lookup and a captured bulkWrite. */
function fakeModel(existing: Array<Record<string, unknown>>) {
    const bulkWrite = vi.fn().mockResolvedValue({});
    const chain = { hint: () => chain, lean: () => chain, exec: async () => existing };
    return { model: { find: () => chain, bulkWrite } as never, bulkWrite };
}

const KEY = 'url:https://example.com/m/1';
const fresh = new Date('2026-02-01T00:00:00Z');

const incoming: EntityDoc = {
    id: 'new-id',
    category: 'movie',
    sourceName: 'TMDB',
    url: 'https://example.com/m/1',
    name: 'The Matrix',
    itemInfo: { title: 'The Matrix', vote_average: 8.2 },
    quality: { overall: 90 },
    trustScore: 9,
    fetchedAt: fresh,
    identityKeys: [KEY],
};

const stored = (review?: string) => ({
    _id: 'oid-1',
    id: 'old-id',
    identityKeys: [KEY],
    canonicalName: null,
    aliases: [],
    review: { state: review ?? 'unreviewed' },
});

const updateOf = (bulkWrite: ReturnType<typeof vi.fn>): Record<string, any> =>
    (bulkWrite.mock.calls[0]![0] as Array<{ updateOne: { update: Record<string, any> } }>)[0]!.updateOne.update;

describe('persistBatch refresh mode', () => {
    it('overwrites data on a matched, unreviewed entity', async () => {
        const { model, bulkWrite } = fakeModel([stored()]);
        const res = await persistBatch(model, [{ ...incoming }], { mode: 'refresh' });

        expect(res).toMatchObject({ inserted: 0, matched: 1 });
        const update = updateOf(bulkWrite);
        expect(update.$set).toMatchObject({
            name: 'The Matrix',
            trustScore: 9,
            quality: { overall: 90 },
            fetchedAt: fresh,
            refreshFailures: 0,
            'itemInfo.title': 'The Matrix',
            'itemInfo.vote_average': 8.2,
        });
        expect(update.$set.lastCheckedAt).toBeInstanceOf(Date);
        expect(update.$unset).toEqual({ nextRefreshAt: '' });
    });

    it('does NOT overwrite an approved or edited entity — only the check timestamps move', async () => {
        for (const state of ['approved', 'edited']) {
            const { model, bulkWrite } = fakeModel([stored(state)]);
            await persistBatch(model, [{ ...incoming }], { mode: 'refresh' });

            const update = updateOf(bulkWrite);
            expect(Object.keys(update.$set)).toEqual(['lastCheckedAt']);
            expect(update.$max.lastSeenAt).toBeInstanceOf(Date);
            expect(update.$unset).toBeUndefined();
        }
    });

    it('default sighting mode still updates names only', async () => {
        const { model, bulkWrite } = fakeModel([stored()]);
        await persistBatch(model, [{ ...incoming }]);

        const update = updateOf(bulkWrite);
        expect(update.$set).toBeUndefined();
        expect(update.$unset).toBeUndefined();
        expect(update.$max).toBeDefined();
    });

    it('still inserts an unmatched doc in refresh mode', async () => {
        const { model, bulkWrite } = fakeModel([]);
        const res = await persistBatch(model, [{ ...incoming }], { mode: 'refresh' });
        expect(res).toMatchObject({ inserted: 1, matched: 0 });
        expect(bulkWrite.mock.calls[0]![0][0]).toHaveProperty('insertOne');
    });
});

describe('buildRefreshSet', () => {
    it('skips undefined fields so a sparse refresh cannot blank stored data', () => {
        const set = buildRefreshSet(
            { id: 'x', name: 'N', description: undefined, itemInfo: { a: 1, b: undefined, 'bad.key': 2 } },
            fresh,
        );
        expect(set).not.toHaveProperty('description');
        expect(set).toMatchObject({ name: 'N', 'itemInfo.a': 1, fetchedAt: fresh, lastCheckedAt: fresh });
        expect(set).not.toHaveProperty('itemInfo.b');
        expect(set).not.toHaveProperty(['itemInfo.bad.key']);
    });
});
