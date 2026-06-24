import type { RedisClientType } from 'redis';
import ConnectionManager from './connection_manager.js';
import logger from '../utils/logger.js';

/**
 * Cross-process event bus for search lifecycle events.
 *
 * The consumer process holds the `ReevEngine` and emits local events
 * (`search:saved`, `search:data`, `search:error`, `search:complete`).
 * These events need to reach the API process so the HTTP layer can
 * implement fast-path waits and SSE streaming.
 *
 * The bus serialises every event to a per-search Redis pub/sub channel
 * (`reev:search:events:<searchId>`). API-side subscribers can listen for
 * the lifetime of one request and unsubscribe on completion / disconnect.
 */

export type SearchBusEventType = 'saved' | 'data' | 'error' | 'complete' | 'result';

export interface SearchBusEvent {
    type: SearchBusEventType;
    searchId: string;
    payload: unknown;
}

const channelFor = (searchId: string): string => `reev:search:events:${searchId}`;

export class SearchEventBus {
    private publisher: RedisClientType | null = null;

    async init(): Promise<void> {
        // Reuse the shared Redis client for publishing.
        this.publisher = ConnectionManager.getInstance().getRedisClient();
    }

    async publish(event: SearchBusEvent): Promise<void> {
        if (!this.publisher) throw new Error('SearchEventBus: not initialised');
        try {
            await this.publisher.publish(channelFor(event.searchId), JSON.stringify(event));
        } catch (err) {
            logger.error({ err, searchId: event.searchId }, 'SearchEventBus: publish failed');
        }
    }

    /**
     * Subscribes to a single search's event stream. Returns an `unsubscribe`
     * function that closes the dedicated subscriber connection.
     *
     * A duplicate Redis client is required because subscribers cannot run
     * normal commands on the same connection.
     */
    async subscribe(
        searchId: string,
        handler: (event: SearchBusEvent) => void,
    ): Promise<() => Promise<void>> {
        const shared = ConnectionManager.getInstance().getRedisClient();
        const sub = shared.duplicate();
        await sub.connect();

        const channel = channelFor(searchId);
        await sub.subscribe(channel, (raw) => {
            try {
                const evt = JSON.parse(raw) as SearchBusEvent;
                handler(evt);
            } catch (err) {
                logger.warn({ err, searchId }, 'SearchEventBus: malformed event');
            }
        });

        return async () => {
            try {
                await sub.unsubscribe(channel);
                await sub.quit();
            } catch (err) {
                logger.debug({ err }, 'SearchEventBus: unsubscribe error');
            }
        };
    }
}
