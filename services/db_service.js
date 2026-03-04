import mongoose from 'mongoose';
import 'dotenv/config';
import ReevItemSchema from '../schemas/reev_item_schema.js';

/**
 * @class DBService - Provides query methods against the reevitems MongoDB collection.
 * Used by the API layer to fetch results that the engine has saved.
 */
export default class DBService {
    constructor() {
        this.model = null;
    }

    /**
     * Ensures the mongoose connection is ready and the model is available.
     */
    async init() {
        // Reuse existing connection / model from ReevItemSchema module
        if (mongoose.connection.readyState === 0) {
            await mongoose.connect(process.env.MONGODB_URI, {
                useNewUrlParser: true,
                useUnifiedTopology: true,
                maxPoolSize: 100,
            });
        }

        if (mongoose.models.reevitems) {
            this.model = mongoose.model('reevitems');
        } else {
            this.model = mongoose.model('reevitems', ReevItemSchema);
        }
    }

    /**
     * Searches the reevitems collection for items matching the given query.
     *
     * @param {Object} params
     * @param {string} params.searchPhrase - The search phrase to match.
     * @param {string} [params.category] - Optional category filter (e.g. 'movies', 'Google').
     * @param {string} [params.sourceName] - Optional source API name filter (e.g. 'Tmdb').
     * @param {number} [params.page=1] - Page number for pagination.
     * @param {number} [params.limit=20] - Number of items per page.
     * @param {string} [params.sortBy='_id'] - Field to sort by.
     * @param {string} [params.sortOrder='desc'] - Sort order ('asc' or 'desc').
     * @returns {Promise<{ items: Object[], total: number, page: number, limit: number, totalPages: number }>}
     */
    async searchItems({ searchPhrase, category, sourceName, page = 1, limit = 20, sortBy = '_id', sortOrder = 'desc' }) {
        await this._ensureModel();

        const filter = {};

        if (searchPhrase) {
            filter.searchPhrase = { $regex: searchPhrase, $options: 'i' };
        }
        if (category) {
            filter.category = category;
        }
        if (sourceName) {
            filter.sourceName = sourceName;
        }

        const skip = (page - 1) * limit;
        const sort = { [sortBy]: sortOrder === 'asc' ? 1 : -1 };

        const [items, total] = await Promise.all([
            this.model.find(filter).sort(sort).skip(skip).limit(limit).lean().exec(),
            this.model.countDocuments(filter).exec(),
        ]);

        return {
            items,
            total,
            page,
            limit,
            totalPages: Math.ceil(total / limit),
        };
    }

    /**
     * Gets a single item by its constructed id.
     * @param {string} id - The item's unique id field.
     * @returns {Promise<Object|null>}
     */
    async getItemById(id) {
        await this._ensureModel();
        return this.model.findOne({ id }).lean().exec();
    }

    /**
     * Ensures the model is initialized.
     */
    async _ensureModel() {
        if (!this.model) {
            await this.init();
        }
    }
}
