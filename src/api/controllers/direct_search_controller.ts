import type { Request, Response, NextFunction } from 'express';
import { sanitizeSearchQuery, isValidSearchId } from '../../commons/utils/sanitize.js';
import { MAX_PAGE_SIZE, DEFAULT_PAGE_SIZE } from '../../commons/constants.js';
import { config } from '../../commons/config.js';
import logger from '../../commons/utils/logger.js';
import ConnectionManager from '../../commons/services/connection_manager.js';
import { SearchPaginationCache } from '../../commons/services/search_pagination_cache.js';
import type { SearchBusEvent } from '../../commons/services/search_event_bus.js';
import { applyLiveConsensus } from '../../commons/quality/apply_consensus.js';

/**
 * Maximum delay (ms) the controller waits for portion results before responding
 * with whatever has arrived. Short-circuited by the `complete` event.
 */
const SEARCH_WAIT_MS = config.SEARCH_WAIT_MS;

/**
 * Normalises the `sources` query param into a list of plugin names. Accepts
 * repeated (`?sources=a&sources=b`) and comma-separated (`?sources=a,b`) forms.
 * An empty result means "search all sources".
 */
function parseSourcesParam(raw: unknown): string[] {
    const parts = Array.isArray(raw) ? raw : [raw];
    return parts
        .flatMap((p) => (typeof p === 'string' ? p.split(',') : []))
        .map((s) => s.trim())
        .filter(Boolean);
}

/**
 * GET /api/search/direct?q=<query>&searchId=<uuid>&page=<n>&pageSize=<n>&sources=<a,b>
 *
 * Runs a live (non-persisted), searchId-scoped paginated search: the requested
 * `pageSize` is split across all sources, each source returns its portion from
 * its cached cursor, and the aggregated page is returned to the client.
 *
 * The client MUST supply a stable `searchId` (UUID). Page 1 opens the session;
 * later pages advance every source's cursor and require the session to still
 * exist (unknown/expired ids are rejected).
 */
export async function directSearchHandler(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
        const { searchPublisher, eventBus } = req.ctx;

        const query = sanitizeSearchQuery(req.query['q'] as string | undefined);
        if (!query) {
            res.status(400).json({ error: 'Missing required query parameter: q' });
            return;
        }

        const searchId = req.query['searchId'];
        if (!isValidSearchId(searchId)) {
            res.status(400).json({ error: 'Missing or invalid searchId — a UUID is required' });
            return;
        }

        const page = Math.max(1, parseInt(req.query['page'] as string, 10) || 1);
        let pageSize = Math.min(
            MAX_PAGE_SIZE,
            Math.max(1, parseInt(req.query['pageSize'] as string, 10) || DEFAULT_PAGE_SIZE),
        );

        // Sources: empty = all. Frozen at page 1 so every page of a session
        // searches the same sources, even if a later request omits the param.
        let sources = parseSourcesParam(req.query['sources']);

        const cache = new SearchPaginationCache(ConnectionManager.getInstance().getRedisClient());
        const session = await cache.getSession(searchId);
        const fresh = !session;
        if (!fresh) {
            if(session.sources && sources.length > 0 && JSON.stringify(session.sources) !== JSON.stringify(sources)) {
                res.status(400).json({ error: 'Sources cannot be changed mid search. Please start a new search session.' });
                return;
            }
            pageSize = session.pageSize;
            sources = session.sources ?? [];
        } else{
            await cache.createSession(searchId, { query, pageSize, sources, createdAt: Date.now() });
        }

        // Aggregate every source's portion until the search completes (or the wait
        // elapses). Subscribe BEFORE publishing — the event bus is at-most-once, so
        // a subscriber bound after publish could miss results.
        const results: Record<string, unknown>[] = [];
        let hasMore = false;
        let resolveDone: () => void = () => {};
        const done = new Promise<void>((resolve) => { resolveDone = resolve; });
        const timer = setTimeout(resolveDone, SEARCH_WAIT_MS);

        // Resolve as soon as every source has reported (via `started`'s totalTasks
        // + a completion count), so a dropped/late `complete` can't stall us until
        // the timeout. `complete` and the timeout remain fallbacks.
        let expected: number | null = null;
        let received = 0;
        const maybeDone = (): void => {
            if (expected !== null && received >= expected) {
                clearTimeout(timer);
                resolveDone();
            }
        };

        const handler = (evt: SearchBusEvent): void => {
            if (evt.searchId !== searchId) return;
            switch (evt.type) {
                case 'started': {
                    const p = evt.payload as { totalTasks?: number } | undefined;
                    if (typeof p?.totalTasks === 'number') { expected = p.totalTasks; maybeDone(); }
                    break;
                }
                case 'result':
                case 'data': {
                    const payload = (evt.payload ?? {}) as { items?: { data?: unknown[]; hasMore?: boolean } };
                    const items = payload.items;
                    if (items && Array.isArray(items.data)) {
                        results.push(...(items.data as Record<string, unknown>[]));
                        if (items.hasMore) hasMore = true;
                    }
                    received++;
                    maybeDone();
                    break;
                }
                case 'error':
                    // A failed source still counts as reported.
                    received++;
                    maybeDone();
                    break;
                case 'complete':
                    clearTimeout(timer);
                    resolveDone();
                    break;
            }
        };

        let unsubscribe: (() => Promise<void>) | null = null;
        try {
            unsubscribe = await eventBus.subscribe(searchId, handler);
        } catch (err) {
            clearTimeout(timer);
            logger.error({ err, searchId }, 'direct search: failed to subscribe to event bus');
            res.status(502).json({ searchId, query, error: 'Failed to subscribe to event bus' });
            return;
        }

        // Client disconnect → stop waiting and tear down.
        req.on('close', () => { clearTimeout(timer); resolveDone(); });

        searchPublisher.publish(query, { searchId, persist: false, paginate: true, pageSize, page, fresh, sources });

        await done;
        if (unsubscribe) {
            try { await unsubscribe(); } catch (err) {
                logger.debug({ err, searchId }, 'direct search: unsubscribe error');
            }
        }

        // Every source has now reported, so cross-source agreement is knowable.
        // Results arrive already scored, but each worker only saw its own
        // endpoint — this is the first point where corroboration between them
        // can be measured, so refine the affected scores before responding.
        applyLiveConsensus(results);

        if (!res.headersSent) {
            res.json({ searchId, query, page, pageSize, results, hasMore });
        }
    } catch (error) {
        next(error);
    }
}
