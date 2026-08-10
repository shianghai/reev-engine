import mongoose, { type Model } from 'mongoose';
import ReevItemSchema from '../schemas/reev_item_schema.js';
import ConnectionManager from './connection_manager.js';
import logger from '../utils/logger.js';
import type { ReevItem, PaginatedResponse, ScrollResponse } from '../types/engine.js';
import { overallOf } from '../quality/compute_quality.js';

// ─── Scroll cursor ───────────────────────────────────────────────────────────

interface ScrollCursor {
    overall: number;
    id: mongoose.Types.ObjectId;
}

/** Encodes a keyset position as `"<overall>_<objectId>"`. */
export function buildScrollCursor(overall: number, id: string): string {
    return `${overall}_${id}`;
}

/**
 * Decodes a scroll cursor, tolerating the legacy `_id`-only form so a client
 * mid-scroll across a deploy is not broken. Returns `null` for anything
 * unparseable — the scroll simply restarts rather than erroring.
 */
export function parseScrollCursor(cursor?: string): ScrollCursor | null {
    if (!cursor) return null;

    const sep = cursor.lastIndexOf('_');
    const rawOverall = sep === -1 ? null : cursor.slice(0, sep);
    const rawId = sep === -1 ? cursor : cursor.slice(sep + 1);

    if (!mongoose.Types.ObjectId.isValid(rawId)) return null;
    const id = new mongoose.Types.ObjectId(rawId);

    const overall = rawOverall === null ? Number.NaN : Number(rawOverall);
    // Legacy `_id`-only cursor: start from the top of the score range so no
    // document is skipped, and let the `_id` tiebreak carry the position.
    return { overall: Number.isFinite(overall) ? overall : Number.MAX_SAFE_INTEGER, id };
}

/**
 * Provides query methods against the reevitems MongoDB collection.
 * Uses ConnectionManager for shared MongoDB connection.
 */
export default class DBService {
    private model: Model<ReevItem> | null = null;

    /**
     * Ensures the mongoose connection is ready and the model is available.
     * Delegates connection management to ConnectionManager.
     */
    async init(): Promise<void> {
        const connMgr = ConnectionManager.getInstance();
        if (!connMgr.isMongoReady) {
            await connMgr.init();
        }

        this.model = mongoose.models['reevitems']
            ? (mongoose.model('reevitems') as Model<ReevItem>)
            : (mongoose.model<ReevItem>('reevitems', ReevItemSchema));

        logger.info('DBService initialised');
    }

    /**
     * Searches the reevitems collection for items matching the given query.
     */
    async searchItems({
        searchPhrase,
        category,
        sourceName,
        sourceNames,
        page = 1,
        pageSize = 20,
        // Best-quality first. This is the point of the quality model: the old
        // default (`_id` desc) returned results in insertion order, so the score
        // was computed, indexed, and then ignored.
        sortBy = 'quality.overall',
        sortOrder = 'desc',
    }: {
        searchPhrase?: string;
        category?: string;
        sourceName?: string;
        /** Restrict to any of these source names (used to scope by selected plugins). */
        sourceNames?: string[];
        page?: number;
        pageSize?: number;
        sortBy?: string;
        sortOrder?: 'asc' | 'desc';
    }): Promise<PaginatedResponse<ReevItem>> {
        await this._ensureModel();

        const filter: Record<string, unknown> = {};
        if (searchPhrase) filter['searchPhrase'] = { $regex: searchPhrase, $options: 'i' };
        if (category) filter['category'] = category;
        if (sourceName) filter['sourceName'] = sourceName;
        if (sourceNames && sourceNames.length > 0) filter['sourceName'] = { $in: sourceNames };

        const skip = (page - 1) * pageSize;
        // `_id` breaks ties so equal-scoring documents keep a stable order
        // across pages — without it, paging can repeat or drop rows.
        const direction: 1 | -1 = sortOrder === 'asc' ? 1 : -1;
        const sort: Record<string, 1 | -1> = sortBy === '_id'
            ? { _id: direction }
            : { [sortBy]: direction, _id: -1 };

        const [items, total] = await Promise.all([
            this.model!.find(filter).sort(sort).skip(skip).limit(pageSize).lean().exec(),
            this.model!.countDocuments(filter).exec(),
        ]);

        return {
            items: items as ReevItem[],
            total,
            page,
            pageSize,
            totalPages: Math.ceil(total / pageSize),
        };
    }

    /**
     * Gets a single item by its constructed id.
     */
    async getItemById(id: string): Promise<ReevItem | null> {
        await this._ensureModel();
        return this.model!.findOne({ id }).lean().exec() as Promise<ReevItem | null>;
    }

    /**
     * Cursor-based scrolling through results, best quality first.
     *
     * Keyset pagination (no skip overhead) over the compound
     * `{ quality.overall: -1, _id: -1 }` index. The cursor is composite —
     * `"<overall>_<objectId>"` — because ordering by score alone is not unique:
     * with an `_id`-only cursor, documents sharing a score would be repeated or
     * skipped at page boundaries. The `_id` component breaks those ties.
     *
     * Cursors are opaque to clients, so this is a same-shape change; a stale
     * `_id`-only cursor from an older client is still accepted.
     */
    async scrollItems({
        searchPhrase,
        cursor,
        pageSize = 20,
    }: {
        searchPhrase: string;
        cursor?: string;
        pageSize?: number;
    }): Promise<ScrollResponse<ReevItem>> {
        await this._ensureModel();

        const filter: Record<string, unknown> = {
            searchPhrase: { $regex: searchPhrase, $options: 'i' },
        };

        const parsed = parseScrollCursor(cursor);
        if (parsed) {
            filter['$or'] = [
                { 'quality.overall': { $lt: parsed.overall } },
                { 'quality.overall': parsed.overall, _id: { $lt: parsed.id } },
                // Documents predating the quality model have no `overall` at
                // all; Mongo sorts missing values below every number, so they
                // belong after any scored document.
                { 'quality.overall': { $exists: false }, _id: { $lt: parsed.id } },
            ];
        }

        // Fetch one extra to determine hasMore
        const items = await this.model!
            .find(filter)
            .sort({ 'quality.overall': -1, _id: -1 })
            .limit(pageSize + 1)
            .lean()
            .exec() as (ReevItem & { _id: mongoose.Types.ObjectId })[];

        const hasMore = items.length > pageSize;
        if (hasMore) items.pop();

        const last = items[items.length - 1];
        const nextCursor = hasMore && last
            ? buildScrollCursor(overallOf(last), last._id.toString())
            : null;

        return { items: items as ReevItem[], nextCursor, hasMore };
    }

    private async _ensureModel(): Promise<void> {
        if (!this.model) await this.init();
    }
}
