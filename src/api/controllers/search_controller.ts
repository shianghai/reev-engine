import type { Request, Response, NextFunction } from 'express';
import { sanitizeSearchQuery } from '../../commons/utils/sanitize.js';
import { MAX_PAGE_SIZE, DEFAULT_PAGE_SIZE } from '../../commons/constants.js';
import { config } from '../../commons/config.js';
import logger from '../../commons/utils/logger.js';
import type { SearchEventBus, SearchBusEvent } from '../../commons/services/search_event_bus.js';

/**
 * Maximum delay (ms) the controller will wait before querying the DB.
 * Short-circuited as soon as the consumer publishes a `saved` (count > 0)
 * or `complete` event on the per-search event bus channel.
 */
const SEARCH_WAIT_MS = config.SEARCH_WAIT_MS;

/**
 * Resolves as soon as the consumer publishes a `saved` (with count > 0)
 * or `complete` event for `searchId`, or `timeoutMs` elapses.
 */
export async function waitForFirstSave(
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
 * GET /api/search?q=<query>&page=<page>&pageSize=<pageSize>
 *
 * Publishes a search task to the consumer over RabbitMQ, waits for the
 * consumer to report initial persistence (or times out), then returns
 * whatever has been persisted so far. The consumer keeps processing
 * additional pages in the background after the response is sent.
 */
export async function searchHandler(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
        const { dbService, searchPublisher, eventBus } = req.ctx;

        const query = sanitizeSearchQuery(req.query['q'] as string | undefined);
        if (!query) {
            res.status(400).json({ error: 'Missing required query parameter: q' });
            return;
        }

        const page = Math.max(1, parseInt(req.query['page'] as string, 10) || 1);
        const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(req.query['pageSize'] as string, 10) || DEFAULT_PAGE_SIZE));

        // 1. Publish the search task to RabbitMQ for the consumer.
        const { searchId } = searchPublisher.publish(query);

        // 2. Wait for the consumer to signal first-save (fast path) OR timeout.
        await waitForFirstSave(eventBus, searchId, SEARCH_WAIT_MS);

        // 3. Query whatever the consumer has persisted so far.
        const results = await dbService.searchItems({
            searchPhrase: query,
            page,
            pageSize,
        });

        // 4. Return results. The consumer continues paginating in the background.
        res.json({
            searchId,
            query,
            results,
        });
    } catch (error) {
        next(error);
    }
}
