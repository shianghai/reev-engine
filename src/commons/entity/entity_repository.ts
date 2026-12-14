/**
 * Entity write path — dedupe on write.
 *
 * Replaces `insertMany(docs, { ordered: false })`, which silently swallowed
 * duplicate-key errors and so could only ever de-duplicate on an exact `id`
 * match. Google's `idProps: [title, url, source]` means a page whose `<title>`
 * changed hashes to a different `id` and lands as a second document; the same
 * happens when two endpoints of one plugin return the same product.
 *
 * Here a re-sighting is recognised by {@link resolveIdentityKeys} and updates
 * **names only**. Nothing else on an existing entity is ever touched — not
 * `itemInfo`, not `quality`, not `trustScore`, not `review`, not `fetchedAt` —
 * so a human-approved record cannot be silently overwritten by a later crawl.
 *
 * The one exception is an explicit **refresh** write (`mode: 'refresh'`, used by
 * the entity refresher): it replaces the stored data with the freshly fetched
 * data — except for human-reviewed entities (`approved` / `edited`), which only
 * get their `lastSeenAt` / `lastCheckedAt` bumped.
 */

import type { Model } from 'mongoose';
import { resolveIdentityKeys, identityMatches } from './identity.js';
import logger from '../utils/logger.js';

/** The document shape `buildReevDocuments` produces. */
export interface EntityDoc extends Record<string, unknown> {
    id: string;
    category?: string;
    sourceName?: string;
    url?: string;
    itemInfo?: Record<string, unknown>;
    name?: string;
    canonicalName?: string | null;
    canonicalKey?: string;
    canonicalNameConfidence?: number;
    aliases?: string[];
    identityKeys?: string[];
    fetchedAt?: Date;
}

/** The projection the pre-write lookup needs — nothing more crosses the wire. */
interface ExistingEntity {
    _id: unknown;
    id?: string;
    identityKeys?: string[];
    canonicalName?: string | null;
    canonicalNameConfidence?: number;
    aliases?: string[];
    review?: { state?: string };
}

/**
 * `sighting` (default): a match updates names only.
 * `refresh`: a match overwrites data, unless the entity is human-reviewed.
 */
export type PersistMode = 'sighting' | 'refresh';

export interface PersistBatchOptions {
    mode?: PersistMode;
}

export interface PersistBatchResult {
    inserted: number;
    matched: number;
    /** `id` of every document written or matched, in input order, for the raw archive. */
    resolvedIds: string[];
}

/** A reviewer's decision always outranks an extractor's. */
const PROTECTED_REVIEW_STATES = new Set(['approved', 'edited']);

/** Whether a refresh may overwrite this entity's data. */
export function isRefreshProtected(reviewState: string | undefined): boolean {
    return PROTECTED_REVIEW_STATES.has(reviewState ?? '');
}

/** The top-level data fields a refresh replaces on a matched, unreviewed entity. */
const REFRESH_FIELDS = [
    'description', 'imageUrl', 'url', 'name', 'subcategory',
    'confidence', 'status', 'quality', 'trustScore', 'trustTier', 'enriched', 'fetchedAt',
] as const;

/** Picks the refreshed data fields off a doc, skipping `undefined` (a refresh must not blank fields it did not fetch). */
export function buildRefreshSet(doc: EntityDoc, now: Date): Record<string, unknown> {
    const set: Record<string, unknown> = {};
    for (const field of REFRESH_FIELDS) {
        if (doc[field] !== undefined) set[field] = doc[field];
    }
    // `itemInfo` merges key by key rather than being replaced: a detail endpoint
    // can return a sparser record than a search hit (TMDB's omits `genre_ids`),
    // and replacing the whole object would silently drop what it did not repeat.
    for (const [key, value] of Object.entries(doc.itemInfo ?? {})) {
        if (value === undefined || key.includes('.') || key.startsWith('$')) continue;
        set[`itemInfo.${key}`] = value;
    }
    set['fetchedAt'] = doc.fetchedAt ?? now;
    set['lastCheckedAt'] = now;
    set['refreshFailures'] = 0;
    return set;
}

/**
 * Folds documents that share an identity key into one before any write.
 *
 * Without this the bulkWrite races itself: two docs in the same page that are
 * the same entity would both miss the lookup and both insert.
 */
function foldWithinBatch(docs: EntityDoc[]): EntityDoc[] {
    const folded: EntityDoc[] = [];

    for (const doc of docs) {
        const keys = doc.identityKeys ?? [];
        const existing = keys.length > 0
            ? folded.find((f) => identityMatches(keys, f.identityKeys ?? []))
            : undefined;

        if (!existing) {
            folded.push(doc);
            continue;
        }

        // Merge names into the survivor; everything else is the first sighting's.
        existing.aliases = mergeNames(existing, [
            doc.name, doc.canonicalName, ...(doc.aliases ?? []),
        ]);
        existing.identityKeys = [...new Set([...(existing.identityKeys ?? []), ...keys])];
        if (shouldPromoteCanonical(existing, doc)) {
            existing.canonicalName = doc.canonicalName ?? null;
            if (doc.canonicalKey !== undefined) existing.canonicalKey = doc.canonicalKey;
            if (doc.canonicalNameConfidence !== undefined) {
                existing.canonicalNameConfidence = doc.canonicalNameConfidence;
            }
        }
    }

    return folded;
}

/** Case-insensitively merges candidate names into a doc's alias list. */
function mergeNames(
    target: { canonicalName?: string | null; aliases?: string[] },
    candidates: Array<string | null | undefined>,
): string[] {
    const seen = new Set<string>();
    const canonical = target.canonicalName?.trim().toLowerCase();
    if (canonical) seen.add(canonical);

    const out: string[] = [];
    for (const candidate of [...(target.aliases ?? []), ...candidates]) {
        if (typeof candidate !== 'string') continue;
        const value = candidate.trim();
        if (!value) continue;
        const key = value.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(value);
    }
    return out;
}

/**
 * Whether an incoming sighting's canonical name should replace the stored one.
 *
 * True when the stored name is absent, or when the new one is more confident AND
 * a human has not already ruled on the record.
 */
function shouldPromoteCanonical(
    existing: { canonicalName?: string | null; canonicalNameConfidence?: number; review?: { state?: string } },
    incoming: { canonicalName?: string | null; canonicalNameConfidence?: number },
): boolean {
    const incomingName = incoming.canonicalName?.trim();
    if (!incomingName) return false;

    if (!existing.canonicalName) return true;

    if (PROTECTED_REVIEW_STATES.has(existing.review?.state ?? '')) return false;

    const before = existing.canonicalNameConfidence ?? 0;
    const after = incoming.canonicalNameConfidence ?? 0;
    return after > before;
}

/**
 * Writes a batch of entity documents, de-duplicating against what is already
 * stored. Returns the counts and the resolved `id` per input document.
 *
 * One extra `find` per batch, on the `{identityKeys: 1}` index with an `$in` of
 * at most a page of keys — a single index scan, cheaper than the duplicate-key
 * error path `insertMany(ordered:false)` pays today.
 */
export async function persistBatch(
    model: Model<Record<string, unknown>>,
    input: EntityDoc[],
    options: PersistBatchOptions = {},
): Promise<PersistBatchResult> {
    const refresh = options.mode === 'refresh';
    const now = new Date();
    if (!Array.isArray(input) || input.length === 0) {
        return { inserted: 0, matched: 0, resolvedIds: [] };
    }

    // Ensure every doc carries its keys before anything else reads them.
    for (const doc of input) {
        if (!Array.isArray(doc.identityKeys) || doc.identityKeys.length === 0) {
            doc.identityKeys = resolveIdentityKeys({
                itemInfo: doc.itemInfo,
                url: typeof doc.url === 'string' ? doc.url : undefined,
                category: typeof doc.category === 'string' ? doc.category : undefined,
                canonicalKey: doc.canonicalKey,
                sourceName: typeof doc.sourceName === 'string' ? doc.sourceName : undefined,
            });
        }
    }

    const docs = foldWithinBatch(input);

    const allKeys = [...new Set(docs.flatMap((d) => d.identityKeys ?? []))];

    let existing: ExistingEntity[] = [];
    if (allKeys.length > 0) {
        existing = await model
            .find(
                { identityKeys: { $in: allKeys } },
                {
                    _id: 1, id: 1, identityKeys: 1, canonicalName: 1,
                    canonicalNameConfidence: 1, aliases: 1, 'review.state': 1,
                },
            )
            .hint({ identityKeys: 1 })
            .lean()
            .exec() as unknown as ExistingEntity[];
    }

    const ops: Record<string, unknown>[] = [];
    const resolvedIds: string[] = [];
    let inserted = 0;
    let matched = 0;

    for (const doc of docs) {
        const keys = doc.identityKeys ?? [];
        const hit = keys.length > 0
            ? existing.find((e) => identityMatches(keys, e.identityKeys ?? []))
            : undefined;

        if (!hit) {
            ops.push({ insertOne: { document: doc } });
            resolvedIds.push(doc.id);
            inserted++;
            continue;
        }

        matched++;
        resolvedIds.push(hit.id ?? doc.id);

        const newAliases = mergeNames(
            { canonicalName: hit.canonicalName ?? null, aliases: hit.aliases ?? [] },
            [doc.name, doc.canonicalName, ...(doc.aliases ?? [])],
        ).filter((a) => !(hit.aliases ?? []).some((e) => e.toLowerCase() === a.toLowerCase()));

        const newKeys = keys.filter((k) => !(hit.identityKeys ?? []).includes(k));

        const addToSet: Record<string, unknown> = {};
        if (newAliases.length > 0) addToSet['aliases'] = { $each: newAliases };
        if (newKeys.length > 0) addToSet['identityKeys'] = { $each: newKeys };

        const update: Record<string, unknown> = {
            $max: { lastSeenAt: doc.fetchedAt ?? now },
        };
        if (Object.keys(addToSet).length > 0) update['$addToSet'] = addToSet;

        const set: Record<string, unknown> = {};
        if (shouldPromoteCanonical(hit, doc)) {
            set['canonicalName'] = doc.canonicalName;
            set['canonicalKey'] = doc.canonicalKey;
            set['canonicalNameConfidence'] = doc.canonicalNameConfidence;
        }

        if (refresh) {
            if (isRefreshProtected(hit.review?.state)) {
                // Reviewed: the check happened, but the reviewer's data stands.
                set['lastCheckedAt'] = now;
            } else {
                Object.assign(set, buildRefreshSet(doc, now));
                update['$unset'] = { nextRefreshAt: '' };
            }
        }
        if (Object.keys(set).length > 0) update['$set'] = set;

        logger.debug(
            { existingId: hit.id, incomingId: doc.id, keys: newKeys, mode: refresh ? 'refresh' : 'sighting' },
            refresh ? 'entity matched an existing record — refreshing' : 'entity matched an existing record — updating names only',
        );

        ops.push({ updateOne: { filter: { _id: hit._id }, update } });
    }

    if (ops.length > 0) {
        try {
            await model.bulkWrite(ops as never, { ordered: false });
        } catch (err: unknown) {
            // A concurrent writer can still win the race on the unique `id`
            // index between our lookup and this write. Those documents are
            // already stored, so the batch is not lost — but a genuine failure
            // must still surface.
            const bulkErr = err as { code?: number; writeErrors?: Array<{ err?: { code?: number } }> };
            const codes = (bulkErr.writeErrors ?? []).map((e) => e.err?.code);
            const onlyDuplicates = codes.length > 0 && codes.every((c) => c === 11000);
            if (!onlyDuplicates && bulkErr.code !== 11000) {
                logger.error({ err }, 'entity persistBatch: bulkWrite failed');
                throw err;
            }
            logger.debug({ duplicates: codes.length }, 'entity persistBatch: raced a concurrent insert');
        }
    }

    return { inserted, matched, resolvedIds };
}
