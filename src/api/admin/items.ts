/**
 * Saved-items store for the admin portal.
 *
 * Prefers the real `entities` MongoDB collection (same one the engine
 * persists to). If Mongo can't be reached quickly, it falls back to a bundled
 * sample dataset so the portal is still usable offline. Deletes are applied to
 * whichever backing store is active.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { config } from '../../commons/config.js';
import { rescoreReviewed } from '../../commons/quality/review.js';
import { overallOf } from '../../commons/quality/compute_quality.js';
import type { QualityScores, ReviewInfo, ReviewerRole } from '../../commons/quality/types.js';
import * as plugins from './plugins.js';
import { ENTITY_COLLECTION } from '../../commons/constants.js';

export interface Item {
    _id: string;
    id?: string;
    category: string;
    sourceName: string;
    sourceUrl?: string;
    sourceEndpoint?: string;
    searchPhrase: string;
    /** Legacy 0–10 column, derived from `quality.overall`. */
    trustScore: number;
    trustTier: string;
    /** Multi-attribute quality breakdown (0–100 each). */
    quality?: QualityScores;
    /** Human review state — set by this module when an operator saves a result. */
    review?: ReviewInfo;
    fetchedAt?: Date | string;
    __v?: number;
    itemInfo: Record<string, unknown>;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

type Backing = 'mongo' | 'sample';

let backing: Backing = 'sample';
let sampleCache: Item[] = [];
let mongoModel: mongoose.Model<Item> | null = null;
let initPromise: Promise<void> | null = null;

async function loadSample(): Promise<Item[]> {
    if (sampleCache.length) return sampleCache;
    // sample-items.json sits next to this file's source (src/api/admin)
    const candidates = [
        path.resolve(__dirname, 'sample-items.json'),
        path.resolve(process.cwd(), 'src/api/admin/sample-items.json'),
    ];
    for (const c of candidates) {
        try {
            const raw = await fs.readFile(c, 'utf8');
            sampleCache = JSON.parse(raw) as Item[];
            return sampleCache;
        } catch {
            /* try next */
        }
    }
    sampleCache = [];
    return sampleCache;
}

async function tryConnectMongo(): Promise<void> {
    const uri = process.env['MONGODB_URI'];
    if (!uri) return;
    try {
        // A small, dedicated pool: bounded so admin queries never contend with the
        // client-facing pool, and idle-reclaimed so the portal holds no idle sockets.
        const conn = await mongoose
            .createConnection(uri, {
                serverSelectionTimeoutMS: config.ADMIN_MONGO_TIMEOUT_MS,
                maxPoolSize: config.ADMIN_MONGO_POOL_SIZE,
                minPoolSize: 0,
                maxIdleTimeMS: config.ADMIN_MONGO_IDLE_MS,
            })
            .asPromise();
        const schema = new mongoose.Schema({}, { strict: false, collection: ENTITY_COLLECTION });
        mongoModel = conn.model<Item>('entities_admin', schema, ENTITY_COLLECTION);
        // ping to confirm the collection is reachable
        await mongoModel.estimatedDocumentCount().exec();
        backing = 'mongo';
    } catch {
        backing = 'sample';
        mongoModel = null;
    }
}

export async function init(): Promise<void> {
    if (!initPromise) {
        initPromise = (async () => {
            await tryConnectMongo();
            if (backing === 'sample') await loadSample();
        })();
    }
    return initPromise;
}

export function backingStore(): Backing {
    return backing;
}

interface ListArgs {
    search?: string;
    category?: string;
    trustTier?: string;
    /** Filter by human review state (`unreviewed` | `approved` | `rejected` | `edited`). */
    reviewState?: string;
    /** Only items scoring at or above this overall quality (0–100). */
    minQuality?: number;
    page?: number;
    pageSize?: number;
}

export interface ListItemsResult {
    items: Item[];
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
    backing: Backing;
}

function filterSample(list: Item[], { search, category, trustTier, reviewState, minQuality }: ListArgs): Item[] {
    let out = list.slice();
    if (search) {
        const q = search.toLowerCase();
        out = out.filter(
            (i) =>
                String((i.itemInfo as { title?: string })?.title || '').toLowerCase().includes(q) ||
                String(i.searchPhrase || '').toLowerCase().includes(q),
        );
    }
    if (category && category !== 'all') out = out.filter((i) => i.category === category);
    if (trustTier && trustTier !== 'all') out = out.filter((i) => i.trustTier === trustTier);
    if (reviewState && reviewState !== 'all') {
        // Items predating the review model have no block; treat them as unreviewed.
        out = out.filter((i) => (i.review?.state ?? 'unreviewed') === reviewState);
    }
    if (typeof minQuality === 'number') out = out.filter((i) => overallOf(i) >= minQuality);

    // Best-quality first, matching the Mongo-backed ordering.
    return out.sort((a, b) => overallOf(b) - overallOf(a));
}

export async function listItems(args: ListArgs): Promise<ListItemsResult> {
    await init();
    const page = Math.max(1, Math.floor(args.page ?? 1));
    const pageSize = Math.max(1, Math.floor(args.pageSize ?? 25));
    const skip = (page - 1) * pageSize;

    if (backing === 'mongo' && mongoModel) {
        const filter: Record<string, unknown> = {};
        if (args.search) filter['searchPhrase'] = { $regex: args.search, $options: 'i' };
        if (args.category && args.category !== 'all') filter['category'] = args.category;
        if (args.trustTier && args.trustTier !== 'all') filter['trustTier'] = args.trustTier;
        if (args.reviewState && args.reviewState !== 'all') {
            // Documents predating the review model have no block at all, so
            // "unreviewed" must also match a missing field.
            filter['review.state'] = args.reviewState === 'unreviewed'
                ? { $in: ['unreviewed', null] }
                : args.reviewState;
        }
        if (typeof args.minQuality === 'number') {
            filter['quality.overall'] = { $gte: args.minQuality };
        }
        const [docs, total] = await Promise.all([
            mongoModel
                .find(filter)
                .sort({ 'quality.overall': -1, _id: -1 })
                .skip(skip)
                .limit(pageSize)
                .lean()
                .exec() as unknown as Promise<Item[]>,
            mongoModel.countDocuments(filter).exec(),
        ]);
        const items = docs.map((d) => ({ ...d, _id: String(d._id) }));
        return { items, total, page, pageSize, totalPages: Math.ceil(total / pageSize), backing };
    }

    const all = filterSample(await loadSample(), args);
    const total = all.length;
    const items = all.slice(skip, skip + pageSize);
    return { items, total, page, pageSize, totalPages: Math.ceil(total / pageSize), backing };
}

export async function getItem(id: string): Promise<Item | null> {
    await init();
    if (backing === 'mongo' && mongoModel) {
        const doc = (await mongoModel.findById(id).lean().exec()) as unknown as Item | null;
        return doc ? { ...doc, _id: String(doc._id) } : null;
    }
    const all = await loadSample();
    return all.find((i) => i._id === id) ?? null;
}

export async function deleteItem(id: string): Promise<boolean> {
    await init();
    if (backing === 'mongo' && mongoModel) {
        const res = await mongoModel.deleteOne({ _id: id }).exec();
        return res.deletedCount > 0;
    }
    const before = sampleCache.length;
    sampleCache = sampleCache.filter((i) => i._id !== id);
    return sampleCache.length < before;
}

export async function deleteItems(ids: string[]): Promise<number> {
    await init();
    if (backing === 'mongo' && mongoModel) {
        const res = await mongoModel.deleteMany({ _id: { $in: ids } }).exec();
        return res.deletedCount ?? 0;
    }
    const set = new Set(ids);
    const before = sampleCache.length;
    sampleCache = sampleCache.filter((i) => !set.has(i._id));
    return before - sampleCache.length;
}

/**
 * Deterministic id builder — the same technique the engine's consumer uses when
 * it persists search results (see commons/utils/mongo_utils `constructId`): the
 * `id` is the JSON of the chosen identifying props, with nested object keys
 * sorted so equal items always produce a byte-identical id. The `entities`
 * collection has a unique index on `id`, so this both prevents null-id
 * collisions and makes re-saving the same item idempotent.
 */
function constructId(data: Record<string, unknown>, idProps: string[]): string {
    const idObj: Record<string, unknown> = {};
    for (const prop of idProps) idObj[prop] = data[prop];
    // JSON.stringify drops keys whose value is `undefined`, so unresolved props
    // simply fall out rather than producing a `null`-laden id.
    return JSON.stringify(idObj, (_key, value: unknown) => {
        if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
            const obj = value as Record<string, unknown>;
            const sorted: Record<string, unknown> = {};
            for (const k of Object.keys(obj).sort()) sorted[k] = obj[k];
            return sorted;
        }
        return value;
    });
}

/** The `idProps` of the plugin that produced this item, matched by source name. */
async function idPropsForSource(item: Item): Promise<string[]> {
    try {
        const all = await plugins.listPlugins();
        const p = all.find((pl) => pl.displayName === item.sourceName || pl.name === item.sourceName);
        return Array.isArray(p?.idProps) ? (p.idProps as string[]) : [];
    } catch {
        return [];
    }
}

/**
 * Build a stable, non-null `id` for an item. Prefers the source plugin's
 * `idProps` (matching the engine); falls back to the full `itemInfo` when no
 * idProps resolve, and to a synthetic id only if there is nothing to hash.
 */
async function buildItemId(item: Item): Promise<string> {
    const idProps = await idPropsForSource(item);
    // idProps typically reference mapped fields, which live in itemInfo; overlay
    // itemInfo on the top-level props so either location resolves.
    const source: Record<string, unknown> = { ...item, ...(item.itemInfo ?? {}) };
    let id = idProps.length ? constructId(source, idProps) : '';
    if (!id || id === '{}') {
        const info = item.itemInfo ?? {};
        const keys = Object.keys(info).sort();
        id = keys.length ? constructId(info, keys) : `admin_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    }
    return id;
}

/** Identity of the operator saving a previewed result, if the caller knows it. */
export interface SaveReviewer {
    by?: string | undefined;
    role?: ReviewerRole | undefined;
    confidence?: number | undefined;
    notes?: string | undefined;
}

/**
 * Persist a newly-saved search result (used by Run Search → Save).
 *
 * Saving a previewed result IS the human approval, so the item is marked
 * reviewed and re-scored with the verification factor populated. Records that
 * carry no `quality.factors` to reconstruct from (hand-built items, or ones
 * saved before the quality model existed) keep whatever score they arrived
 * with — better an old number than a fabricated one.
 */
export async function insertItem(item: Item, reviewer: SaveReviewer = {}): Promise<Item> {
    await init();
    const id = item.id && String(item.id).trim() ? String(item.id) : await buildItemId(item);

    const rescored = rescoreReviewed(item.quality, reviewer, { profile: config.QUALITY_PROFILE });
    const reviewed: Item = {
        ...item,
        review: rescored.review,
        ...(rescored.quality ? { quality: rescored.quality, trustScore: rescored.trustScore! } : {}),
    };

    if (backing === 'mongo' && mongoModel) {
        // Upsert on the deterministic id so re-saving the same result updates in
        // place instead of failing with an E11000 duplicate-key error.
        const { _id: _dropId, id: _dropLegacy, ...rest } = reviewed;
        void _dropId; void _dropLegacy;
        const doc = (await mongoModel
            .findOneAndUpdate({ id }, { $set: { ...rest, id } }, { upsert: true, new: true })
            .lean()
            .exec()) as unknown as Item;
        return { ...doc, _id: String(doc._id) };
    }

    const withId: Item = { ...reviewed, id, _id: item._id || `local_${Date.now()}` };
    sampleCache.unshift(withId);
    return withId;
}
