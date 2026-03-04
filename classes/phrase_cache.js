import { createClient } from 'redis';
import 'dotenv/config';

export default class PhraseCache {
    constructor(searchPhrase, endpointName) {
        this.searchPhrase = searchPhrase;
        this.endpointName = endpointName;
        this.client = createClient({ url: process.env.REDIS_URL || 'redis://localhost:6379' });
        this.connected = false;

        this.client.on('error', (err) => {
            console.error('Redis client error:', err);
        });
    }

    /**
     * Ensures the Redis client is connected before performing operations.
     */
    async ensureConnected() {
        if (!this.connected) {
            await this.client.connect();
            this.connected = true;
        }
    }

    /**
     * Builds the Redis key for a given endpoint.
     * @param {string} endPointId
     * @returns {string}
     */
    _cacheKey(endPointId) {
        return `phrase_cache:${endPointId}`;
    }

    /**
     * Retrieves the cache for a given endpoint.
     * @param {string} endPointId
     * @returns {Object|null} cache object with cachedPhrases as a Map, or null if not found
     */
    async getCache(endPointId) {
        try {
            await this.ensureConnected();
            const data = await this.client.get(this._cacheKey(endPointId));
            if (!data) return null;

            const parsed = JSON.parse(data);
            // Convert cachedPhrases plain object back to a Map for compatibility
            parsed.cachedPhrases = new Map(Object.entries(parsed.cachedPhrases || {}));
            return parsed;
        } catch (error) {
            throw error;
        }
    }

    /**
     * Saves the current state of an endpoint cache.
     * @param {Object} cache the cache object to save (cachedPhrases can be a Map or plain object)
     * @returns {Object} the saved cache object with cachedPhrases as a Map
     */
    async saveCache(cache) {
        console.log(cache);
        try {
            await this.ensureConnected();
            const key = this._cacheKey(cache.endPointId);

            // Convert Map to plain object for JSON serialization
            const serializable = {
                ...cache,
                cachedPhrases: cache.cachedPhrases instanceof Map
                    ? Object.fromEntries(cache.cachedPhrases)
                    : cache.cachedPhrases,
            };

            await this.client.set(key, JSON.stringify(serializable));

            // Return the cache with cachedPhrases as a Map (consistent with getCache)
            const result = { ...serializable };
            result.cachedPhrases = new Map(Object.entries(result.cachedPhrases));
            return result;
        } catch (error) {
            throw error;
        }
    }

    /**
     * Disconnects the Redis client.
     */
    async disconnect() {
        if (this.connected) {
            await this.client.disconnect();
            this.connected = false;
        }
    }
}