import { describe, it, expect } from 'vitest';
import { persistBatch, type EntityDoc } from '../entity_repository.js';

/**
 * Minimal stand-in for the Mongoose model: records the ops it is handed and
 * replays a fixed `find` result. The chain mirrors the real call —
 * `.find(...).hint(...).lean().exec()`.
 */
function fakeModel(existing: Record<string, unknown>[] = []) {
    const calls: { find: unknown[]; ops: Record<string, unknown>[] } = { find: [], ops: [] };
    const model = {
        find(filter: unknown, projection: unknown) {
            calls.find.push({ filter, projection });
            return {
                hint: () => ({ lean: () => ({ exec: async () => existing }) }),
            };
        },
        async bulkWrite(ops: Record<string, unknown>[]) {
            calls.ops.push(...ops);
            return { upsertedCount: 0, modifiedCount: 0 };
        },
    };
    return { model: model as never, calls };
}

function doc(over: Partial<EntityDoc> = {}): EntityDoc {
    return {
        id: 'id-1',
        category: 'product',
        sourceName: 'google',
        url: 'https://shop.com/p/iphone',
        itemInfo: { title: 'iPhone 17 Pro' },
        name: 'iPhone 17 Pro',
        canonicalName: 'iPhone 17 Pro',
        canonicalKey: 'iphone 17 pro',
        canonicalNameConfidence: 0.9,
        aliases: [],
        quality: { overall: 80 },
        review: { state: 'unreviewed' },
        fetchedAt: new Date('2024-01-01'),
        ...over,
    };
}

const inserts = (ops: Record<string, unknown>[]): Record<string, unknown>[] =>
    ops.filter((o) => 'insertOne' in o);
const updates = (ops: Record<string, unknown>[]): Record<string, unknown>[] =>
    ops.filter((o) => 'updateOne' in o);

describe('persistBatch', () => {
    it('inserts a document nothing matches', async () => {
        const { model, calls } = fakeModel([]);
        const res = await persistBatch(model, [doc()]);

        expect(res).toMatchObject({ inserted: 1, matched: 0 });
        expect(inserts(calls.ops)).toHaveLength(1);
        expect(updates(calls.ops)).toHaveLength(0);
    });

    it('resolves identity keys for a doc that arrives without them', async () => {
        const { model, calls } = fakeModel([]);
        await persistBatch(model, [doc({ identityKeys: [] })]);

        const inserted = (inserts(calls.ops)[0] as { insertOne: { document: EntityDoc } })
            .insertOne.document;
        expect(inserted.identityKeys).toContain('url:shop.com/p/iphone');
        expect(inserted.identityKeys).toContain('canon:product:iphone 17 pro');
    });

    describe('intra-batch folding', () => {
        it('folds two docs in one page that are the same entity', async () => {
            const { model, calls } = fakeModel([]);
            const res = await persistBatch(model, [
                doc({ id: 'a', name: 'iPhone 17 Pro' }),
                doc({ id: 'b', name: 'Apple iPhone 17 Pro (Unlocked)' }),
            ]);

            // One insert, not two — the bulkWrite must not race itself.
            expect(res.inserted).toBe(1);
            expect(inserts(calls.ops)).toHaveLength(1);

            const inserted = (inserts(calls.ops)[0] as { insertOne: { document: EntityDoc } })
                .insertOne.document;
            expect(inserted.aliases).toContain('Apple iPhone 17 Pro (Unlocked)');
        });

        it('keeps genuinely different entities apart', async () => {
            const { model } = fakeModel([]);
            const res = await persistBatch(model, [
                doc({ id: 'a', url: 'https://shop.com/p/iphone', canonicalKey: 'iphone 17 pro' }),
                doc({ id: 'b', url: 'https://shop.com/p/pixel', canonicalKey: 'pixel 9 pro' }),
            ]);
            expect(res.inserted).toBe(2);
        });
    });

    describe('the names-only update', () => {
        const existing = {
            _id: 'mongo-1',
            id: 'existing-id',
            identityKeys: ['url:shop.com/p/iphone'],
            canonicalName: 'iPhone 17 Pro',
            canonicalNameConfidence: 0.9,
            aliases: ['iPhone 17 Pro Max'],
            review: { state: 'unreviewed' },
        };

        it('updates instead of inserting when identity matches', async () => {
            const { model, calls } = fakeModel([existing]);
            const res = await persistBatch(model, [doc({ id: 'new-id' })]);

            expect(res).toMatchObject({ inserted: 0, matched: 1 });
            expect(inserts(calls.ops)).toHaveLength(0);
            expect(updates(calls.ops)).toHaveLength(1);
        });

        it('reports the EXISTING id so the raw archive links to the right entity', async () => {
            const { model } = fakeModel([existing]);
            const res = await persistBatch(model, [doc({ id: 'new-id' })]);
            expect(res.resolvedIds).toEqual(['existing-id']);
        });

        it('touches NOTHING but names, keys and lastSeenAt', async () => {
            const { model, calls } = fakeModel([existing]);
            await persistBatch(model, [doc({ id: 'new-id', name: 'A Brand New Name' })]);

            const update = (updates(calls.ops)[0] as { updateOne: { update: Record<string, unknown> } })
                .updateOne.update;
            const serialised = JSON.stringify(update);

            // A human-approved entity must not be silently overwritten by a
            // later crawl, so none of these may appear in ANY update document.
            for (const forbidden of ['itemInfo', 'quality', 'trustScore', 'trustTier', 'review', 'fetchedAt', 'enriched']) {
                expect(serialised).not.toContain(forbidden);
            }
            expect(Object.keys(update).sort()).toEqual(['$addToSet', '$max']);
            expect(update['$max']).toHaveProperty('lastSeenAt');
        });

        it('adds only names it does not already have', async () => {
            const { model, calls } = fakeModel([existing]);
            await persistBatch(model, [doc({
                id: 'new-id',
                name: 'iPhone 17 Pro Max',      // already an alias
                aliases: ['Apple iPhone 17 Pro'], // new
            })]);

            const update = (updates(calls.ops)[0] as { updateOne: { update: Record<string, unknown> } })
                .updateOne.update;
            const added = (update['$addToSet'] as { aliases?: { $each: string[] } }).aliases?.$each ?? [];
            expect(added).toContain('Apple iPhone 17 Pro');
            expect(added).not.toContain('iPhone 17 Pro Max');
            // Never the canonical name itself.
            expect(added).not.toContain('iPhone 17 Pro');
        });
    });

    describe('canonical promotion', () => {
        const base = {
            _id: 'm1', id: 'e1', identityKeys: ['url:shop.com/p/iphone'],
            aliases: [], review: { state: 'unreviewed' },
        };

        function promotedSet(ops: Record<string, unknown>[]): Record<string, unknown> | undefined {
            const u = (updates(ops)[0] as { updateOne: { update: Record<string, unknown> } })
                ?.updateOne.update;
            return u?.['$set'] as Record<string, unknown> | undefined;
        }

        it('promotes when the stored canonical name is null', async () => {
            const { model, calls } = fakeModel([{ ...base, canonicalName: null }]);
            await persistBatch(model, [doc({ canonicalName: 'iPhone 17 Pro', canonicalNameConfidence: 0.5 })]);
            expect(promotedSet(calls.ops)).toMatchObject({ canonicalName: 'iPhone 17 Pro' });
        });

        it('promotes a more confident name', async () => {
            const { model, calls } = fakeModel([{ ...base, canonicalName: 'iphone', canonicalNameConfidence: 0.5 }]);
            await persistBatch(model, [doc({ canonicalName: 'iPhone 17 Pro', canonicalNameConfidence: 0.9 })]);
            expect(promotedSet(calls.ops)).toMatchObject({ canonicalName: 'iPhone 17 Pro' });
        });

        it('does NOT promote a less confident name', async () => {
            const { model, calls } = fakeModel([{ ...base, canonicalName: 'iPhone 17 Pro', canonicalNameConfidence: 0.9 }]);
            await persistBatch(model, [doc({ canonicalName: 'buy iphone', canonicalNameConfidence: 0.5 })]);
            expect(promotedSet(calls.ops)).toBeUndefined();
        });

        it.each(['approved', 'edited'])(
            'never overrides a %s record, however confident the extractor is',
            async (state) => {
                const { model, calls } = fakeModel([{
                    ...base, canonicalName: 'Reviewer Chosen Name',
                    canonicalNameConfidence: 0.1, review: { state },
                }]);
                await persistBatch(model, [doc({ canonicalName: 'Extractor Name', canonicalNameConfidence: 1 })]);
                // A reviewer's decision always outranks an extractor's.
                expect(promotedSet(calls.ops)).toBeUndefined();
            },
        );
    });

    it('does no work at all for an empty batch', async () => {
        const { model, calls } = fakeModel([]);
        const res = await persistBatch(model, []);
        expect(res).toEqual({ inserted: 0, matched: 0, resolvedIds: [] });
        expect(calls.find).toHaveLength(0);
        expect(calls.ops).toHaveLength(0);
    });

    it('does not query when no document has any identity key', async () => {
        const { model, calls } = fakeModel([]);
        // No url, no external id, no canonical key → nothing to match on.
        await persistBatch(model, [doc({ url: undefined, itemInfo: {}, canonicalKey: undefined })]);
        expect(calls.find).toHaveLength(0);
        expect(inserts(calls.ops)).toHaveLength(1);
    });
});
