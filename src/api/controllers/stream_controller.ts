import type { Request, Response, NextFunction } from 'express';
import { sanitizeSearchQuery } from '../../commons/utils/sanitize.js';
import logger from '../../commons/utils/logger.js';
import type { SearchBusEvent } from '../../commons/services/search_event_bus.js';

/**
 * GET /api/search/stream?q=<query>
 *
 * Server-Sent Events endpoint. Publishes a streaming search task to the
 * consumer over RabbitMQ, then subscribes to the per-search Redis pub/sub
 * channel and forwards `data` / `error` / `complete` events to the client.
 *
 * Event types written to the SSE stream:
 *   - `started`  — initial event containing the searchId
 *   - `data`     — array of result items from one API page
 *   - `error`    — a task-level error from one API endpoint
 *   - `complete` — all tasks finished, stream ends
 */
export async function streamHandler(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
        const { searchPublisher, eventBus } = req.ctx;

        const query = sanitizeSearchQuery(req.query['q'] as string | undefined);
        if (!query) {
            res.status(400).json({ error: 'Missing required query parameter: q' });
            return;
        }

        // 1. Publish the streaming search task to RabbitMQ.
        const { searchId } = searchPublisher.publish(query, { stream: true });

        // 2. SSE headers.
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no',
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

        writeSse('started', { searchId, query });

        // 3. Subscribe to cross-process events for this searchId.
        let unsubscribe: (() => Promise<void>) | null = null;
        const cleanup = async (): Promise<void> => {
            if (closed) return;
            closed = true;
            if (unsubscribe) {
                try { await unsubscribe(); } catch (err) {
                    logger.debug({ err }, 'stream: unsubscribe error');
                }
            }
        };

        const handler = (evt: SearchBusEvent): void => {
            if (evt.searchId !== searchId) return;
            switch (evt.type) {
                case 'data':
                    writeSse('data', evt.payload);
                    break;
                case 'error':
                    writeSse('error', evt.payload);
                    break;
                case 'complete':
                    writeSse('complete', evt.payload);
                    void cleanup().then(() => res.end());
                    break;
                default:
                    break;
            }
        };

        try {
            unsubscribe = await eventBus.subscribe(searchId, handler);
        } catch (err) {
            logger.error({ err, searchId }, 'stream: failed to subscribe to event bus');
            writeSse('error', { error: 'event bus unavailable' });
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
