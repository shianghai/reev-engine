import { createHash } from 'crypto';
import { z } from 'zod';
import logger from '../../utils/logger.js';
import { config } from '../../config.js';
import ConnectionManager from '../connection_manager.js';

const CACHE_PREFIX = 'ai:extract:';

/**
 * Build a deterministic cache key from the prompt + content.
 * Uses a truncated SHA-256 hash to keep keys short.
 */
function buildKey(instruction: string, content: string): string {
    const hash = createHash('sha256')
        .update(instruction)
        .update('|')
        .update(content)
        .digest('hex')
        .slice(0, 16);
    return `${CACHE_PREFIX}${hash}`;
}

/**
 * Attempt to retrieve a cached extraction result from Redis.
 * Returns `undefined` on cache miss or any error (non-critical).
 */
export async function getCachedExtraction<T extends z.ZodTypeAny>(
    instruction: string,
    content: string,
    schema: T,
): Promise<z.infer<T> | undefined> {
    try {
        const cm = ConnectionManager.getInstance();
        if (!cm.isRedisReady) return undefined;

        const redis = cm.getRedisClient();
        const key = buildKey(instruction, content);
        const raw = await redis.get(key);
        if (!raw) return undefined;

        const parsed = schema.safeParse(JSON.parse(raw));
        if (parsed.success) {
            logger.debug({ key }, 'AI extraction cache hit');
            return parsed.data;
        }
    } catch {
        // Cache miss or parse failure — not critical
    }
    return undefined;
}

/**
 * Generic JSON cache read: returns the value stored under `namespace` for the
 * given key material, or `undefined` on miss/error/Redis-unavailable.
 */
export async function getCachedJson<T = unknown>(namespace: string, keyMaterial: string): Promise<T | undefined> {
    try {
        const cm = ConnectionManager.getInstance();
        if (!cm.isRedisReady) return undefined;
        const redis = cm.getRedisClient();
        const key = namespace + createHash('sha256').update(keyMaterial).digest('hex').slice(0, 16);
        const raw = await redis.get(key);
        return raw ? (JSON.parse(raw) as T) : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Generic JSON cache write under `namespace`. Non-critical.
 *
 * `ttlSeconds` overrides `CACHE_TTL_SECONDS` for callers whose freshness window
 * is dictated by something else — the crawl cache uses the plugin manifest's
 * `refreshIntervalHours`, because how long a crawled page stays valid is a
 * property of the source, not of the cache.
 */
export async function setCachedJson(
    namespace: string,
    keyMaterial: string,
    data: unknown,
    ttlSeconds?: number,
): Promise<void> {
    try {
        const cm = ConnectionManager.getInstance();
        if (!cm.isRedisReady) return;
        const redis = cm.getRedisClient();
        const key = namespace + createHash('sha256').update(keyMaterial).digest('hex').slice(0, 16);
        const ttl = ttlSeconds ?? config.CACHE_TTL_SECONDS;
        if (ttl > 0) {
            await redis.set(key, JSON.stringify(data), { EX: ttl });
        } else {
            await redis.set(key, JSON.stringify(data));
        }
    } catch {
        // Non-critical — the caller still succeeds without caching.
    }
}

/**
 * Store an extraction result in Redis with the configured TTL.
 * Failures are silently ignored (non-critical).
 */
export async function setCachedExtraction(
    instruction: string,
    content: string,
    data: unknown,
): Promise<void> {
    try {
        const cm = ConnectionManager.getInstance();
        if (!cm.isRedisReady) return;

        const redis = cm.getRedisClient();
        const key = buildKey(instruction, content);

        if (config.CACHE_TTL_SECONDS > 0) {
            await redis.set(key, JSON.stringify(data), { EX: config.CACHE_TTL_SECONDS });
        } else {
            await redis.set(key, JSON.stringify(data));
        }
    } catch {
        // Non-critical — extraction still succeeds without caching
    }
}
