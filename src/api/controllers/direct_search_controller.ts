import type { Request, Response, NextFunction } from 'express';
import { sanitizeSearchQuery } from '../../commons/utils/sanitize.js';
import { MAX_PAGE_SIZE, DEFAULT_PAGE_SIZE } from '../../commons/constants.js';
import { config } from '../../commons/config.js';
import logger from '../../commons/utils/logger.js';
import type { SearchEventBus, SearchBusEvent } from '../../commons/services/search_event_bus.js';

/**
 * Maximum delay (ms) the controller will wait before querying the DB.
 * Short-circuited as soon as the consumer publishes a `saved` (count > 0)
 * or `complete` event on the per-search Redis channel.
 */
const SEARCH_WAIT_MS = config.SEARCH_WAIT_MS;

/**
 * Resolves as soon as the consumer publishes a `saved` (with count > 0)
 * or `complete` event for `searchId`, or `timeoutMs` elapses.
 */
async function waitForFirstSave(
    bus: SearchEventBus,
    searchId: string,
    timeoutMs: number,
): Promise<'saved' | 'complete' | 'timeout'> {
    let unsubscribe: (() => Promise<void>) | null = null;

    const result = await new Promise<'saved' | 'complete' | 'timeout'>((resolve) => {
        const timer = setTimeout(() => resolve('timeout'), timeoutMs);

        const handler = (evt: SearchBusEvent): void => {
            if (evt.searchId !== searchId) return;
            if (evt.type === 'saved') {
                const payload = evt.payload as { count?: number } | undefined;
                if (payload && typeof payload.count === 'number' && payload.count > 0) {
                    clearTimeout(timer);
                    resolve('saved');
                }
            } else if (evt.type === 'complete') {
                clearTimeout(timer);
                resolve('complete');
            }
        };

        bus.subscribe(searchId, handler)
            .then((unsub) => { unsubscribe = unsub; })
            .catch((err) => {
                logger.warn({ err, searchId }, 'waitForFirstSave: subscribe failed, falling back to timeout');
            });
    });

    if (unsubscribe) {
        const unsub = unsubscribe as () => Promise<void>;
        await unsub();
    }
    return result;
}

/**
 * GET /api/search/direct?q=<query>&page=<page>&pageSize=<pageSize>
 *
 * Publishes a search task to the consumer,
 * Consumes the results from the consumer and returns them to the client.
 */
export async function directSearchHandler(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
        const { searchPublisher, eventBus } = req.ctx;

        const query = sanitizeSearchQuery(req.query['q'] as string | undefined);

        if (!query) {
            res.status(400).json({ error: 'Missing required query parameter: q' });
            return;
        }

        let closed = false;

        const page = Math.max(1, parseInt(req.query['page'] as string, 10) || 1);

        const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(req.query['pageSize'] as string, 10) || DEFAULT_PAGE_SIZE));

        // 1. Publish the search task to RabbitMQ for the consumer.
        const { searchId } = searchPublisher.publish(query, { stream: false });

        // 3. Subscribe to cross-process events for this searchId.
        let unsubscribe: (() => Promise<void>) | null = null;
        const cleanup = async (): Promise<void> => {
            if (closed) return;
            closed = true;
            if (unsubscribe) {
                try { await unsubscribe(); } catch (err) {
                    logger.debug({ err }, 'direct search: unsubscribe error');
                }
            }
        };

        const handler = (evt: SearchBusEvent): void => {
            if (evt.searchId !== searchId) return;
            switch (evt.type) {
                case 'result':
                    res.json({
                        searchId,
                        query,
                        results: evt.payload.items.data || [],
                    });
                    break;
                case 'error':
                    res.json({
                        searchId,
                        query,
                        "error": "Failed to subscribe to event bus",
                    });
                    break;
                case 'complete':
                    res.json({
                        searchId,
                        query,
                        results: [],
                    });
                    void cleanup().then(() => res.end());
                    break;
                default:
                    console.warn(`direct search: unexpected event type: ${evt.type}`);
                    break;
            }
        };

        try {
            unsubscribe = await eventBus.subscribe(searchId, handler);
        } catch (err) {
            logger.error({ err, searchId }, 'stream: failed to subscribe to event bus');
            res.json({
                searchId,
                query,
                "error": "Failed to subscribe to event bus",
            });
            res.end();
            return;
        }

        // 4. Client disconnect → cleanup.
        req.on('close', () => {
            void cleanup();
        });
        
    } catch (error) {
        next(error);
    }
}
