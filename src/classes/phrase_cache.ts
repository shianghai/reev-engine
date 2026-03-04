import { createClient, type RedisClientType } from 'redis';
import logger from '../utils/logger.js';
import { config } from '../config.js';
import type { PhraseEndpointCache, CachedPhrase } from '../types/engine.js';

/**
 * Redis-backed phrase cache for avoiding redundant API calls.
 * Key pattern: `phrase_cache:{endPointId}`.
 *
 * Accepts an optional external Redis client (from ConnectionManager).
 * If none is provided, creates its own standalone connection (legacy mode).
 */
export default class PhraseCache {
    readonly searchPhrase: string;
    readonly endpointName: string;
    private client: RedisClientType;
    private connected = false;
    private ownsClient: boolean;

    constructor(searchPhrase: string, endpointName: string, externalClient?: RedisClientType) {
        this.searchPhrase = searchPhrase;
        this.endpointName = endpointName;

        if (externalClient) {
            this.client = externalClient;
            this.connected = true;
            this.ownsClient = false;
        } else {
            this.client = createClient({ url: config.REDIS_URL });
            this.client.on('error', (err: Error) => {
                logger.error({ err }, 'Redis client error');
            });
            this.ownsClient = true;
        }
    }

    /** Ensures the Redis client is connected. */
    async ensureConnected(): Promise<void> {
        if (!this.connected) {
            await this.client.connect();
            this.connected = true;
        }
    }

    private _cacheKey(endPointId: string): string {
        return `phrase_cache:${endPointId}`;
    }

    /**
     * Retrieves the cache for a given endpoint.
     */
    async getCache(endPointId: string): Promise<PhraseEndpointCache | null> {
        await this.ensureConnected();
        const data = await this.client.get(this._cacheKey(endPointId));
        if (!data) return null;

        const parsed = JSON.parse(data) as {
            endPointId: string;
            apiName: string;
            cachedPhrases: Record<string, CachedPhrase>;
        };

        return {
            ...parsed,
            cachedPhrases: new Map(Object.entries(parsed.cachedPhrases)),
        };
    }

    /**
     * Saves the current state of an endpoint cache.
     */
    async saveCache(cache: PhraseEndpointCache): Promise<PhraseEndpointCache> {
        await this.ensureConnected();
        const key = this._cacheKey(cache.endPointId);

        const serializable = {
            endPointId: cache.endPointId,
            apiName: cache.apiName,
            cachedPhrases: cache.cachedPhrases instanceof Map
                ? Object.fromEntries(cache.cachedPhrases)
                : cache.cachedPhrases,
        };

        const ttl = config.CACHE_TTL_SECONDS;
        if (ttl > 0) {
            await this.client.set(key, JSON.stringify(serializable), { EX: ttl });
        } else {
            await this.client.set(key, JSON.stringify(serializable));
        }

        return {
            ...serializable,
            cachedPhrases: new Map(Object.entries(
                serializable.cachedPhrases as Record<string, CachedPhrase>,
            )),
        };
    }

    /** Disconnects the Redis client (only if this instance owns it). */
    async disconnect(): Promise<void> {
        if (this.ownsClient && this.connected) {
            await this.client.disconnect();
            this.connected = false;
        }
    }
}
