import { createClient, type RedisClientType } from 'redis';
import logger from '../utils/logger.js';
import { config } from '../config.js';
import { normaliseKey } from '../quality/consensus.js';
import type { CachedPhrase } from '../types/engine.js';

/**
 * Redis-backed phrase cache for avoiding redundant API calls.
 * Key pattern: `phrase_cache:{endPointId}:{phraseKey}` — **one key per phrase**.
 *
 * It used to be one key per *endpoint*, holding every phrase ever searched in a
 * single JSON blob, read-modify-written on every saved page. Two problems, both
 * of which only appear at volume:
 *
 *  1. The value grew linearly with distinct search phrases. At 100k phrases that
 *     is a multi-MB GET + parse + stringify + SET *per saved page*.
 *  2. Concurrent searches on the same endpoint read-modify-wrote the same key,
 *     losing updates and silently corrupting each other's resume positions.
 *
 * One key per phrase is O(1) in size, has no read-modify-write race, and costs
 * nothing to serialise.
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

    /**
     * One key per (endpoint, phrase). The phrase is normalised so "iPhone 16"
     * and "iphone 16" share a resume position rather than each crawling the
     * source from page 1.
     */
    private _cacheKey(endPointId: string, searchPhrase: string): string {
        return `phrase_cache:${endPointId}:${normaliseKey(searchPhrase)}`;
    }

    /** Reads the resume position for one phrase on one endpoint. */
    async getPhrase(endPointId: string, searchPhrase: string): Promise<CachedPhrase | null> {
        await this.ensureConnected();
        const data = await this.client.get(this._cacheKey(endPointId, searchPhrase));
        return data ? (JSON.parse(data) as CachedPhrase) : null;
    }

    /**
     * Writes the resume position for one phrase. A plain SET of a small value —
     * no read, so two concurrent searches on the same endpoint cannot clobber
     * each other's progress on unrelated phrases.
     */
    async setPhrase(endPointId: string, searchPhrase: string, entry: CachedPhrase): Promise<void> {
        await this.ensureConnected();
        const key = this._cacheKey(endPointId, searchPhrase);
        const ttl = config.CACHE_TTL_SECONDS;
        if (ttl > 0) {
            await this.client.set(key, JSON.stringify(entry), { EX: ttl });
        } else {
            await this.client.set(key, JSON.stringify(entry));
        }
    }

    /** Disconnects the Redis client (only if this instance owns it). */
    async disconnect(): Promise<void> {
        if (this.ownsClient && this.connected) {
            await this.client.disconnect();
            this.connected = false;
        }
    }
}
