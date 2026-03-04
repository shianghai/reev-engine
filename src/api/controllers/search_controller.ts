import type { Request, Response, NextFunction } from 'express';
import type { SearchCompleteEvent } from '../../types/engine.js';
import { sanitizeSearchQuery } from '../../utils/sanitize.js';
import { MAX_PAGE_SIZE, DEFAULT_PAGE_SIZE } from '../../constants.js';
import { config } from '../../config.js';

/** Maximum time (ms) to wait for the engine to complete before responding. */
const ENGINE_TIMEOUT_MS = config.ENGINE_TIMEOUT_MS;

/**
 * Returns a Promise that resolves when the engine emits `search:complete`
 * for the given searchId, or rejects after a configurable timeout.
 */
function awaitSearchComplete(
    engine: {
        on(event: string, listener: (...args: unknown[]) => void): void;
        removeListener(event: string, listener: (...args: unknown[]) => void): void;
    },
    searchId: string,
    timeoutMs: number,
): Promise<SearchCompleteEvent> {
    return new Promise<SearchCompleteEvent>((resolve, reject) => {
        const listener = (event: unknown): void => {
            const evt = event as SearchCompleteEvent;
            if (evt.searchId === searchId) {
                clearTimeout(timer);
                engine.removeListener('search:complete', listener);
                resolve(evt);
            }
        };

        const timer = setTimeout(() => {
            engine.removeListener('search:complete', listener);
            reject(new Error(`Search timed out after ${timeoutMs}ms`));
        }, timeoutMs);

        engine.on('search:complete', listener);
    });
}

/**
 * GET /api/search?q=<query>&page=<page>&pageSize=<pageSize>
 *
 * Event-driven: waits for the engine to emit `search:complete` (with timeout)
 * instead of using a fixed delay.  After the response is sent, signals all
 * workers for this search to stop paginating.
 */
export async function searchHandler(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
        const { engine, dbService } = req.ctx;

        const query = sanitizeSearchQuery(req.query['q'] as string | undefined);
        if (!query) {
            res.status(400).json({ error: 'Missing required query parameter: q' });
            return;
        }

        const page = Math.max(1, parseInt(req.query['page'] as string, 10) || 1);
        const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(req.query['pageSize'] as string, 10) || DEFAULT_PAGE_SIZE));

        // 1. Dispatch the search
        let searchId: string;
        let totalTasks: number;
        try {
            ({ searchId, totalTasks } = await engine.search(query));
        } catch (err: unknown) {
            const msg = (err as Error).message || '';
            if (msg.includes('Too many concurrent searches')) {
                res.status(429).json({ error: msg });
                return;
            }
            throw err;
        }

        if (totalTasks === 0) {
            res.json({
                searchId,
                query,
                totalTasks: 0,
                results: { items: [], total: 0, page, pageSize, totalPages: 0 },
            });
            return;
        }

        // 2. Wait for the engine to finish (event-driven, with timeout)
        let errorCount = 0;
        try {
            const completeEvent = await awaitSearchComplete(engine, searchId, ENGINE_TIMEOUT_MS);
            errorCount = completeEvent.errors.length;
        } catch {
            // Timed out — still query whatever has been saved so far
        }

        // 3. Query the database
        const results = await dbService.searchItems({
            searchPhrase: query,
            page,
            pageSize,
        });

        // 4. Return results
        res.json({
            searchId,
            query,
            totalTasks,
            errorCount,
            results,
        });

        // 5. Stop workers — response is already sent, no need to keep paginating
        engine.stopSearch(searchId);
    } catch (error) {
        next(error);
    }
}
