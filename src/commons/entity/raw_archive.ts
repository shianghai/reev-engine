/**
 * Raw upstream archive writer.
 *
 * Stores each source item exactly as it arrived, alongside the search that
 * produced it and the entity it resolved to, so a future extractor can be re-run
 * over historical results without re-querying (and re-paying for) every source.
 *
 * **Off the critical path.** An inline insert would sit between the entity write
 * and the `saved` event the API is blocked on, so {@link archiveRawResults} is
 * called unawaited and never propagates a failure: losing an archive record
 * costs a re-crawl, losing the user's response costs the request.
 *
 * `rawHash` is unique, so replaying a page — which the PhraseCache resume logic
 * makes likely — updates in place rather than duplicating. That makes the write
 * idempotent without any coordination, which is what lets it be fire-and-forget.
 *
 * A record whose entity link never arrives stays `resolution: 'pending'` — the
 * exact state the reprocessor scans for.
 */

import mongoose from 'mongoose';
import { createHash } from 'node:crypto';
import SearchResultItemSchema from '../schemas/search_result_item_schema.js';
import { RAW_RESULT_MODEL } from '../constants.js';
import { resolveIdentityKeys } from './identity.js';
import logger from '../utils/logger.js';

export interface ArchiveContext {
    searchId?: string | undefined;
    searchPhrase: string;
    sourceName: string;
    sourceDisplayName?: string | undefined;
    sourceUrl?: string | undefined;
    sourceEndpoint: string;
    page?: number | undefined;
    requestUrl?: string | undefined;
    category?: string | undefined;
}

/** One raw item paired with the entity id it resolved to, if any. */
export interface ArchiveEntry {
    raw: Record<string, unknown>;
    entityId?: string | undefined;
    resolution?: 'new' | 'matched' | 'skipped' | 'pending';
}

/** Stable stringify: sorted keys at every level, so the hash is order-independent. */
function canonicalJson(value: unknown): string {
    return JSON.stringify(value, (_key, val: unknown) => {
        if (val !== null && typeof val === 'object' && !Array.isArray(val)) {
            const obj = val as Record<string, unknown>;
            const sorted: Record<string, unknown> = {};
            for (const k of Object.keys(obj).sort()) sorted[k] = obj[k];
            return sorted;
        }
        return val;
    });
}

/** `sha256` over `{ sourceName, sourceEndpoint, raw }` in canonical form. */
export function rawHashOf(sourceName: string, sourceEndpoint: string, raw: unknown): string {
    return createHash('sha256')
        .update(canonicalJson({ sourceName, sourceEndpoint, raw }))
        .digest('hex');
}

function model(): mongoose.Model<Record<string, unknown>> {
    return (mongoose.models[RAW_RESULT_MODEL]
        ?? mongoose.model(RAW_RESULT_MODEL, SearchResultItemSchema)) as mongoose.Model<Record<string, unknown>>;
}

/**
 * Archives one page of raw upstream items.
 *
 * Never throws — call it unawaited. Returns the number of records written or
 * refreshed, which is useful in tests but ignored on the request path.
 */
export async function archiveRawResults(
    entries: ArchiveEntry[],
    ctx: ArchiveContext,
): Promise<number> {
    if (!Array.isArray(entries) || entries.length === 0) return 0;

    try {
        if (mongoose.connection.readyState < 1) return 0;

        const now = new Date();
        const ops = entries.map((entry, position) => {
            const rawHash = rawHashOf(ctx.sourceName, ctx.sourceEndpoint, entry.raw);
            return {
                updateOne: {
                    filter: { rawHash },
                    update: {
                        $set: {
                            searchId: ctx.searchId,
                            searchPhrase: ctx.searchPhrase,
                            sourceName: ctx.sourceName,
                            sourceDisplayName: ctx.sourceDisplayName,
                            sourceUrl: ctx.sourceUrl,
                            sourceEndpoint: ctx.sourceEndpoint,
                            page: ctx.page,
                            position,
                            requestUrl: ctx.requestUrl,
                            raw: entry.raw,
                            rawHash,
                            identityKeys: resolveIdentityKeys({
                                itemInfo: entry.raw,
                                category: ctx.category,
                                sourceName: ctx.sourceName,
                            }),
                            entityId: entry.entityId ?? null,
                            resolution: entry.resolution ?? (entry.entityId ? 'matched' : 'pending'),
                        },
                        // Only on first write: a replay must not reset the
                        // reprocessor's own bookkeeping.
                        $setOnInsert: { fetchedAt: now, processedAt: null, reprocessCount: 0 },
                    },
                    upsert: true,
                },
            };
        });

        const res = await model().bulkWrite(ops as never, { ordered: false });
        return (res.upsertedCount ?? 0) + (res.modifiedCount ?? 0);
    } catch (err) {
        // Deliberately swallowed: the archive is a durability nicety, and the
        // caller is a request the user is waiting on.
        logger.warn(
            { err, source: ctx.sourceName, endpoint: ctx.sourceEndpoint },
            'raw archive write failed — results are unaffected',
        );
        return 0;
    }
}
