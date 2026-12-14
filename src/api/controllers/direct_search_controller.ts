import type { Request, Response, NextFunction } from 'express';
import { sanitizeSearchQuery, isValidSearchId } from '../../commons/utils/sanitize.js';
import { MAX_PAGE_SIZE, DEFAULT_PAGE_SIZE } from '../../commons/constants.js';
import { config } from '../../commons/config.js';
import logger from '../../commons/utils/logger.js';
import ConnectionManager from '../../commons/services/connection_manager.js';
import { SearchPaginationCache } from '../../commons/services/search_pagination_cache.js';
import type { SearchBusEvent } from '../../commons/services/search_event_bus.js';

/**
 * Maximum delay (ms) the controller waits for portion results before responding
 * with whatever has arrived. Short-circuited by the `complete` event.
 */
const SEARCH_WAIT_MS = config.SEARCH_WAIT_MS;

/**
 * Projects one worker document down to the shape its source actually produced —
 * the endpoint's `schemaMapper` output, or its custom transformer's output.
 *
 * Workers emit full persisted-document form (`id`, `quality`, `review`,
 * `sourceUrl`, the knowledge-graph columns, …) because the live and persist
 * paths share `buildReevDocuments`. None of that envelope belongs in this
 * endpoint's response; the mapped fields live in `itemInfo`.
 */
function toSourceShape(doc: Record<string, unknown>): Record<string, unknown> {
    const itemInfo = doc['itemInfo'];
    const base = itemInfo && typeof itemInfo === 'object' && !Array.isArray(itemInfo)
        ? itemInfo as Record<string, unknown>
        : doc;

    // Lift the core entity fields on top of the source-shaped payload. They are
    // already present in `itemInfo` for most sources, but under whatever name
    // that plugin's mapper chose — lifting them guarantees the four keys exist
    // and mean the same thing across every source, which is the whole point of
    // grouping by source rather than flattening.
    //
    // `identityKeys` is deliberately NOT projected: it is internal.
    const out: Record<string, unknown> = { ...base };
    for (const field of ['name', 'description', 'imageUrl', 'url', 'canonicalName'] as const) {
        const value = doc[field];
        if (value !== undefined && value !== null) out[field] = value;
    }
    return out;
}

/**
 * GET /api/search/direct?q=<query>&searchId=<uuid>&page=<n>&pageSize=<n>&sources=["a","b"]
 *
 * Runs a live (non-persisted), searchId-scoped paginated search: the requested
 * `pageSize` is split across all sources, each source returns its portion from
 * its cached cursor, and the aggregated page is returned to the client.
 *
 * The client MUST supply a stable `searchId` (UUID). Page 1 opens the session;
 * later pages advance every source's cursor and require the session to still
 * exist (unknown/expired ids are rejected).
 *
 * Each item carries the four core entity fields (`name`, `description`,
 * `imageUrl`, `url`) plus `canonicalName`, lifted on top of that source's own
 * payload so a client can render any item without per-source knowledge.
 *
 * `results` is keyed by source (plugin id — the same values `sources` takes),
 * and every requested source gets a key even when it returned nothing, so the
 * response shape is stable. Each item carries ONLY the fields that source's
 * `schemaMapper` (or its custom transformer) produced — sources return
 * different field sets, which is exactly why they are grouped rather than
 * flattened into one array.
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

        // Sources: empty/omitted = all. Frozen at page 1 so every page of a
        // session searches the same sources, even if a later request omits the
        // param.
        const rawSources = req.query['sources'] as string | undefined;
        let sources: string[] = [];
        if (rawSources !== undefined && rawSources !== '') {
            let parsed: unknown;
            try {
                parsed = JSON.parse(rawSources);
            } catch {
                res.status(400).json({ error: 'Invalid sources value. Sources must be a JSON list of strings' });
                return;
            }
            if (!Array.isArray(parsed) || parsed.some((s) => typeof s !== 'string')) {
                res.status(400).json({ error: 'Invalid sources value. Sources must be a list of strings' });
                return;
            }
            sources = parsed as string[];
        }else{
            res.status(400).json({ error: 'Sources is required' });
            return;
        }

        const cache = new SearchPaginationCache(ConnectionManager.getInstance().getRedisClient());
        const session = await cache.getSession(searchId);
        const fresh = !session;
        if (!fresh) {
            // Only a session that actually froze a source list can be "changed".
            // A page-1 request that omitted `sources` stores `[]` (= all sources),
            // and rejecting a later page for naming sources against that empty
            // list was a false positive — the session's choice wins either way.
            if(session.sources?.length && sources.length > 0 && JSON.stringify(session.sources) !== JSON.stringify(sources)) {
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
        //
        // Results are grouped by source id, seeded with the requested sources so a
        // source that errored or returned nothing still shows up as an empty array.
        // When `sources` is empty (= all), keys appear as sources report.
        const groups = new Map<string, Record<string, unknown>[]>(
            sources.map((source) => [source, []]),
        );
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
                    const payload = (evt.payload ?? {}) as {
                        source?: string;
                        items?: { data?: unknown[]; hasMore?: boolean };
                    };
                    const items = payload.items;
                    if (items && Array.isArray(items.data)) {
                        // One event = one source-endpoint, so the payload's source
                        // id is the group these items belong to.
                        const source = payload.source ?? 'unknown';
                        let group = groups.get(source);
                        if (!group) {
                            group = [];
                            groups.set(source, group);
                        }
                        group.push(...(items.data as Record<string, unknown>[]));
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

        // Project each source's documents down to the shape that source
        // produced. No cross-source consensus pass runs here: it only revises
        // `quality`/`trustScore`, neither of which survives this projection.
        const results: Record<string, Record<string, unknown>[]> = {};
        for (const [source, docs] of groups) {
            results[source] = docs.map(toSourceShape);
        }

        if (!res.headersSent) {
            res.json({ searchId, query, page, pageSize, results, hasMore });
        }
    } catch (error) {
        next(error);
    }
}
