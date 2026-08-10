import mongoose from 'mongoose';
import { createClient, type RedisClientType } from 'redis';
import logger from '../utils/logger.js';
import { config } from '../config.js';

/**
 * Singleton that manages MongoDB and Redis connections.
 *
 * - One shared Mongoose connection pool (configurable maxPoolSize)
 * - One shared Redis client (reused across PhraseCache instances)
 * - Explicit `shutdown()` lifecycle for graceful teardown
 *
 * Workers should call `ConnectionManager.getInstance().init()` once on
 * startup rather than creating ad-hoc connections per endpoint.
 */
export default class ConnectionManager {
    private static instance: ConnectionManager | null = null;

    private mongoReady = false;
    private redisClient: RedisClientType | null = null;
    private redisReady = false;

    private constructor() {
        // private — use getInstance()
    }

    static getInstance(): ConnectionManager {
        if (!ConnectionManager.instance) {
            ConnectionManager.instance = new ConnectionManager();
        }
        return ConnectionManager.instance;
    }

    // ─── Initialisation ──────────────────────────────────────────────────

    /**
     * Connects to both MongoDB and Redis if not already connected.
     * Safe to call multiple times — idempotent.
     */
    async init(): Promise<void> {
        await Promise.all([
            this.initMongo(),
            this.initRedis(),
        ]);
    }

    /**
     * Connects only Redis (no MongoDB). Idempotent. Used by non-persisting
     * workers that need Redis for pagination cursors and AI-result caches but
     * must not depend on the database being reachable.
     */
    async ensureRedis(): Promise<void> {
        await this.initRedis();
    }

    private async initMongo(): Promise<void> {
        if (this.mongoReady || mongoose.connection.readyState >= 1) {
            this.mongoReady = true;
            return;
        }

        await mongoose.connect(config.MONGODB_URI, {
            maxPoolSize: config.MONGO_POOL_SIZE
        });

        this.mongoReady = true;
        logger.info('ConnectionManager: MongoDB connected');
    }

    private async initRedis(): Promise<void> {
        if (this.redisReady && this.redisClient) return;

        this.redisClient = createClient({ url: config.REDIS_URL }) as RedisClientType;

        this.redisClient.on('error', (err: Error) => {
            logger.error({ err }, 'ConnectionManager: Redis client error');
        });

        await this.redisClient.connect();
        this.redisReady = true;
        logger.info('ConnectionManager: Redis connected');
    }

    // ─── Accessors ───────────────────────────────────────────────────────

    /** Returns the shared Redis client. Throws if not initialised. */
    getRedisClient(): RedisClientType {
        if (!this.redisClient || !this.redisReady) {
            throw new Error('ConnectionManager: Redis not initialised — call init() first');
        }
        return this.redisClient;
    }

    /** Returns true if MongoDB is connected. */
    get isMongoReady(): boolean {
        return this.mongoReady && mongoose.connection.readyState >= 1;
    }

    /** Returns true if Redis is connected. */
    get isRedisReady(): boolean {
        return this.redisReady && this.redisClient !== null;
    }

    // ─── Shutdown ────────────────────────────────────────────────────────

    /**
     * Gracefully disconnects all managed connections.
     */
    async shutdown(): Promise<void> {
        const tasks: Promise<void>[] = [];

        if (this.mongoReady) {
            tasks.push(
                mongoose.disconnect().then(() => {
                    this.mongoReady = false;
                    logger.info('ConnectionManager: MongoDB disconnected');
                }),
            );
        }

        if (this.redisClient && this.redisReady) {
            tasks.push(
                this.redisClient.disconnect().then(() => {
                    this.redisReady = false;
                    this.redisClient = null;
                    logger.info('ConnectionManager: Redis disconnected');
                }),
            );
        }

        await Promise.allSettled(tasks);
        ConnectionManager.instance = null;
    }
}
