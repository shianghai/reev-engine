import type { Request, Response, NextFunction } from 'express';
import type { SearchDataEvent, SearchErrorEvent, SearchCompleteEvent } from '../../types/engine.js';
import { sanitizeSearchQuery } from '../../utils/sanitize.js';

/**
 * GET /api/search/stream?q=<query>
 *
 * Server-Sent Events endpoint that streams search results in real time.
 * Each page of results from each plugin is pushed as an SSE `data` event
 * as soon as it arrives from the worker threads.
 *
 * Event types:
 *   - `data`     — array of result items from one API page
 *   - `error`    — a task-level error from one API endpoint
 *   - `complete` — all tasks finished, stream ends
 *
 * The client can abort by closing the connection (EventSource.close()),
 * which triggers `stopSearch` to halt all remaining worker pagination.
 */
export async function streamHandler(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
        const { engine } = req.ctx;

        const query = sanitizeSearchQuery(req.query['q'] as string | undefined);
        if (!query) {
            res.status(400).json({ error: 'Missing required query parameter: q' });
            return;
        }

        // Dispatch the streaming search
        let searchId: string;
        let totalTasks: number;
        try {
            ({ searchId, totalTasks } = await engine.searchStream(query));
        } catch (err: unknown) {
            const msg = (err as Error).message || '';
            if (msg.includes('Too many concurrent searches')) {
                res.status(429).json({ error: msg });
                return;
            }
            throw err;
        }

        // ── SSE headers ──
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no', // Disable nginx buffering
        });
        res.flushHeaders();
        req.socket.setNoDelay(true);

        let eventId = 0;
        let closed = false;

        const writeSse = (event: string, data: unknown): void => {
            if (closed) return;
            eventId++;
            res.write(`event: ${event}\nid: ${eventId}\ndata: ${JSON.stringify(data)}\n\n`);
        };

        // Send initial started event
        writeSse('started', { searchId, query, totalTasks });

        if (totalTasks === 0) {
            writeSse('complete', { searchId, query, totalTasks: 0, errorCount: 0 });
            res.end();
            return;
        }

        // ── Event listeners scoped to this searchId ──

        const onData = (evt: SearchDataEvent): void => {
            if (evt.searchId !== searchId) return;
            writeSse('data', {
                apiName: evt.apiName,
                endPointName: evt.endPointName,
                items: evt.items,
            });
        };

        const onError = (evt: SearchErrorEvent): void => {
            if (evt.searchId !== searchId) return;
            writeSse('error', {
                apiName: evt.apiName,
                endPointName: evt.endPointName,
                error: evt.error instanceof Error ? evt.error.message : String(evt.error),
            });
        };

        const onComplete = (evt: SearchCompleteEvent): void => {
            if (evt.searchId !== searchId) return;
            writeSse('complete', {
                searchId: evt.searchId,
                query: evt.query,
                totalTasks: evt.totalTasks,
                errorCount: evt.errors.length,
            });
            cleanup();
            res.end();
        };

        const cleanup = (): void => {
            if (closed) return;
            closed = true;
            engine.removeListener('search:data', onData);
            engine.removeListener('search:error', onError);
            engine.removeListener('search:complete', onComplete);
        };

        engine.on('search:data', onData);
        engine.on('search:error', onError);
        engine.on('search:complete', onComplete);

        // ── Client disconnect → abort ──
        req.on('close', () => {
            cleanup();
            engine.stopSearch(searchId);
        });
    } catch (error) {
        next(error);
    }
}
