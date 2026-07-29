import mongoose, { type Model } from 'mongoose';
import ReevItemSchema from '../schemas/reev_item_schema.js';
import ConnectionManager from './connection_manager.js';
import logger from '../utils/logger.js';
import type { ReevItem, PaginatedResponse, ScrollResponse } from '../types/engine.js';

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
        sortBy = '_id',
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
        const sort: Record<string, 1 | -1> = { [sortBy]: sortOrder === 'asc' ? 1 : -1 };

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
     * Cursor-based scrolling through results.
     * Uses MongoDB _id for keyset pagination (no skip overhead).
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

        if (cursor) {
            filter['_id'] = { $lt: new mongoose.Types.ObjectId(cursor) };
        }

        // Fetch one extra to determine hasMore
        const items = await this.model!
            .find(filter)
            .sort({ _id: -1 })
            .limit(pageSize + 1)
            .lean()
            .exec() as (ReevItem & { _id: mongoose.Types.ObjectId })[];

        const hasMore = items.length > pageSize;
        if (hasMore) items.pop();

        const nextCursor = hasMore && items.length > 0
            ? items[items.length - 1]!._id.toString()
            : null;

        return { items: items as ReevItem[], nextCursor, hasMore };
    }

    private async _ensureModel(): Promise<void> {
        if (!this.model) await this.init();
    }
}
