import { isMainThread, parentPort } from 'node:worker_threads';
import EndPointHandler from '../classes/end_point_handler.js';
import 'dotenv/config';
import { saveResponse, getPhraseCache, buildReevDocuments } from '../utils/mongo_utils.js';
import PhraseCache from '../classes/phrase_cache.js';
import ConnectionManager from '../services/connection_manager.js';
import EntitySchema from '../schemas/entity_schema.js';
import logger from '../utils/logger.js';
import GenericApiWrapper from '../plugins/generic_wrapper.js';
import { DEFAULT_PAGE_SIZE, PORTION_FETCH_RETRIES, PORTION_FETCH_BASE_DELAY_MS } from '../constants.js';
import { retryWithBackoff } from '../utils/axios_utils.js';
import { SearchPaginationCache, type EndpointCursor } from '../services/search_pagination_cache.js';
import { buildDefaultPipeline, buildPipelineContext } from '../pipeline/index.js';
import type { Pipeline } from '../pipeline/pipeline.js';
import type { PipelineContext } from '../pipeline/types.js';
import type { Logger } from 'pino';
import type ApiWrapper from '../classes/api_wrapper.js';
import type { WorkerTask, SchemaMapperEntry } from '../types/config.js';
import type { DbItemProps } from '../types/engine.js';

/**
 * State for the task currently in flight. A worker thread is long-lived and
 * serves many tasks in sequence, so `stopped` (the abort flag the main thread
 * sets) and `settled` (has this task already reported its terminal message)
 * belong to the task, not to the thread.
 */
interface TaskState {
    stopped: boolean;
    settled: boolean;
}

/** The task being processed right now, or null when the worker is idle. */
let current: TaskState | null = null;

function safePost(msg: unknown): void {
    try {
        parentPort?.postMessage(msg);
    } catch {
        // Channel already torn down — nothing we can do.
    }
}

/**
 * Ends the given task. The `__taskDone` envelope is the ONLY message the pool
 * treats as terminal, so every other post (`{ type: 'saved' }`, per-page
 * `{ type: 'results' }`) is free to be intermediate. `payload` keeps the shape
 * the engine already expects, so it is unwrapped and handed on unchanged.
 *
 * The worker deliberately does NOT close its port here: it stays in the pool
 * and waits for the next task.
 */
function finish(state: TaskState, payload: unknown): void {
    if (state.settled) return;
    state.settled = true;
    safePost({ __taskDone: true, payload });
}

process.on('uncaughtException', (err: Error) => {
    logger.error({ err }, 'Uncaught exception in worker thread');
    if (current) finish(current, { err: err.message });
});

process.on('unhandledRejection', (reason: unknown) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    logger.error({ err }, 'Unhandled rejection in worker thread');
    if (current) finish(current, { err: err.message });
});

if (!isMainThread && parentPort) {
    parentPort.on('message', (msg: unknown) => {
        // Stop signal from the main thread — applies to the in-flight task.
        // EndPointHandler checks this between pages and stops paginating.
        if (msg && typeof msg === 'object' && (msg as Record<string, unknown>).type === 'stop') {
            if (current) {
                current.stopped = true;
                logger.debug('Worker received stop signal');
            }
            return;
        }

        const task = msg as WorkerTask;

        // Tripwire: the pool serialises tasks per worker, so this should never
        // fire. Reject rather than interleave two tasks in one isolate.
        if (current && !current.settled) {
            logger.error(
                { searchId: task.searchId, api: task.apiName, endpoint: task.endPointName },
                'Worker received a task while another was still in flight',
            );
            safePost({ __taskDone: true, payload: { err: 'Worker busy — task rejected' } });
            return;
        }

        const state: TaskState = { stopped: false, settled: false };
        current = state;

        void handleTask(task, state).catch((err: unknown) => {
            const e = err instanceof Error ? err : new Error(String(err));
            logger.error({ err: e, searchId: task.searchId }, 'Worker task failed');
            finish(state, { err: e.message });
        });
    });

    async function handleTask(task: WorkerTask, state: TaskState): Promise<void> {
        const workerLog = logger.child({ searchId: task.searchId, api: task.apiName, endpoint: task.endPointName });

        const {
            categoryName,
            apiName,
            endPointName,
            baseUrl,
            query,
            _idProps,
            schemaMapper,
            trustScore,
        } = task;

        const dbItemProps: DbItemProps = {
            category: categoryName,
            sourceName: apiName,
            sourceUrl: baseUrl,
            sourceEndpoint: endPointName,
            searchPhrase: query,
            trustScore,
        };

        if (!task.pluginConfig || !task.pluginEndpoint) {
            finish(state, { err: 'Worker task missing pluginConfig/pluginEndpoint' });
            return;
        }

        const wrapper: ApiWrapper = new GenericApiWrapper(
            '',
            baseUrl,
            query,
            task.pluginEndpoint,
            task.pluginConfig,
        );

        // Item-processing pipeline (extract-name → extract-type → reserved KG
        // fields). Runs on parsed items before persist/stream, uniformly for
        // every path. Built once per task.
        const pipeline = buildDefaultPipeline();
        const pipelineCtx = buildPipelineContext(task);

        // An endpoint with a custom transformer has already produced its final
        // item shape, so the schemaMapper must not be run over it again.
        const transformerName = task.pluginEndpoint.transformer;
        const preserveItemShape = !!transformerName && transformerName !== 'schemaMapper';

        // searchId-scoped paginated mode: fetch only this endpoint's portion,
        // resuming from (and advancing) the cursor cached for the searchId. This
        // path never persists and never runs the full pagination loop.
        if (task.paginate) {
            await runPaginatedPortion(task, state, wrapper, workerLog, pipeline, pipelineCtx, dbItemProps, _idProps, preserveItemShape);
            return;
        }

        const shouldPersist = task.persist !== false;
        const shouldStream = task.stream === true;

        // Initialise worker-local connections (workers have their own V8 isolate)
        let phraseCacheInstance: PhraseCache | null = null;

        if (shouldPersist) {
            const connMgr = ConnectionManager.getInstance();
            await connMgr.init();
            phraseCacheInstance = new PhraseCache(query, endPointName, connMgr.getRedisClient());
        }

        // Response listener — parses, saves (or streams), then triggers next page via 'saved' event.
        // Pagination continues until all pages are fetched or a stop signal arrives.
        async function responseListener(response: unknown): Promise<void> {
            try {

                if (!response) return;

                const data = await wrapper.parseResponse(response, schemaMapper);
                if (!data) return;

                // Run the item pipeline (name/type extraction + reserved KG
                // fields) before either persisting or streaming.
                data.results = await pipeline.run(data.results, pipelineCtx);

                if (!shouldPersist) {
                    // Stream results back to main thread without saving to DB.
                    // Live results go through the SAME scorer as persisted ones,
                    // so a non-persisting source is not left for controllers to
                    // invent a trust score for.
                    const live = buildReevDocuments(data.results, dbItemProps, _idProps, schemaMapper, { preserveItemShape });
                    safePost({ type: 'results', data: live.docs, consensus: live.consensusEntries });
                    const nextPage = wrapper.getNextPage(response);
                    if (nextPage > 0 && data.currentPage <= data.totalPages) {
                        endPointHandler.emit('saved', nextPage, data.totalPages);
                    }
                    return;
                }

                const result = await saveResponse(
                    data,
                    EntitySchema,
                    null,
                    _idProps,
                    dbItemProps,
                    phraseCacheInstance!,
                    schemaMapper,
                    { preserveItemShape, searchId: task.searchId, persistMode: task.refresh ? 'refresh' : 'sighting' },
                );

                // Notify main thread that data has been persisted to the DB.
                // Intermediate: anything that isn't the `__taskDone` envelope is
                // forwarded to the pool's `onProgress` and leaves the task open.
                const savedCount = Array.isArray(data.results) ? data.results.length : 0;
                if (savedCount > 0) {
                    safePost({ type: 'saved', count: savedCount, consensus: result?.consensusEntries ?? [] });
                }

                // Stream results back to main thread in addition to saving
                if (shouldStream) {
                    safePost({ type: 'results', data: data.results });
                }

                if (result?.current_page && result.current_page <= result.total_pages) {
                    const nextPage = wrapper.getNextPage(response);
                    if (nextPage > 0) {
                        endPointHandler.emit('saved', nextPage, result.total_pages);
                    }
                }
            } catch (error) {
                workerLog.error({ err: error }, 'Error in worker responseListener');
            }
        }

        function doneListener(): void {
            finish(state, 'completed successfully');
        }

        const endPointHandler = new EndPointHandler(
            wrapper,
            endPointName,
            responseListener,
            doneListener,
            () => state.stopped,
        );

        try {
            let lastPageQueried = 0;
            let totalPages = 100;

            if (shouldPersist && phraseCacheInstance) {
                const cache = await getPhraseCache(phraseCacheInstance, endPointName, apiName, query);
                lastPageQueried = cache?.lastPageQueried ?? 0;
                totalPages = cache?.totalPages ?? 5;
            }

            // `depth=shallow` caps how far this run paginates. The endpoint
            // still resumes where it left off; it just stops sooner.
            if (typeof task.maxPages === 'number' && task.maxPages > 0) {
                totalPages = Math.min(totalPages, lastPageQueried + task.maxPages);
            }

            workerLog.debug({ lastPageQueried, totalPages, maxPages: task.maxPages }, 'Cache state');

            if (lastPageQueried !== undefined) {
                await endPointHandler.handleRequestMethod(lastPageQueried + 1, totalPages);
            } else {
                await endPointHandler.handleRequestMethod(1, totalPages || 100);
            }
        } catch (error: unknown) {
            finish(state, { err: (error as Error).message });
        }
        // NOTE: no terminal message here. `handleRequestMethod` returns after the
        // FIRST page; later pages are driven detached by the handler's 'saved'
        // event. Only `doneListener` knows the endpoint is finished.
    }
}

/**
 * Runs the searchId-scoped paginated portion for one source-endpoint and one
 * client `page`: resolves where this page begins for the endpoint (cached start
 * cursor → cheap resume; cache miss → recompute from page 1 by skipping the
 * earlier pages' items), fetches exactly `task.pageSize` items, posts them once
 * as the terminal message, and caches the start of the NEXT page so the next
 * request resumes precisely and re-requesting this page is idempotent.
 */
async function runPaginatedPortion(
    task: WorkerTask,
    state: TaskState,
    wrapper: ApiWrapper,
    log: Logger,
    pipeline: Pipeline,
    pipelineCtx: PipelineContext,
    dbItemProps: DbItemProps,
    idProps: string[],
    preserveItemShape: boolean,
): Promise<void> {
    const portion = typeof task.pageSize === 'number' ? task.pageSize : DEFAULT_PAGE_SIZE;
    const page = typeof task.page === 'number' && task.page > 0 ? task.page : 1;
    const endpointId = SearchPaginationCache.endpointId(task.categoryName, task.apiName, task.endPointName);

    // Use the shared Redis client (no Mongo) so the pagination cursor cache AND
    // the ai_enriched AI-result cache (ai/cache.ts, which reads this same client)
    // are both available on the live/direct path.
    const connMgr = ConnectionManager.getInstance();

    try {
        await connMgr.ensureRedis();
        const cache = new SearchPaginationCache(connMgr.getRedisClient());

        if (portion <= 0) {
            finish(state, { type: 'results', data: [], hasMore: false });
            return;
        }

        // Resolve this page's start position for the endpoint. `fresh` marks the
        // first request of a session, so any cursor left over from an earlier run
        // that reused this searchId must be ignored rather than resumed.
        let start: EndpointCursor = { page: 1, offset: 0, exhausted: false };
        let skip = 0;
        if (page > 1 && !task.fresh) {
            const cached = await cache.getCursor(task.searchId, endpointId, page);
            if (cached) {
                if (cached.exhausted) {
                    // Carry the marker forward. Without it only every OTHER page
                    // short-circuits: the next one finds no cursor, falls into the
                    // skip-recompute path, and pays a full upstream walk just to
                    // rediscover the same end of data.
                    await cache.setCursor(task.searchId, endpointId, page + 1, cached);
                    finish(state, { type: 'results', data: [], hasMore: false });
                    return;
                }
                start = cached;
            } else {
                // Cache miss (jumped ahead / expired): recompute from the start by
                // discarding the items belonging to the earlier pages.
                skip = (page - 1) * portion;
            }
        }

        const { items, cursor, hasMore, failed } = await fetchPortion(
            wrapper, task.endPointName, task.schemaMapper, start, portion, skip, log,
        );

        // A failed upstream call is not an end-of-data signal. Writing its cursor
        // would mark this endpoint exhausted for the next page and serve an empty
        // slice for the whole CACHE_TTL_SECONDS window without ever retrying — so
        // when nothing was retrieved, leave the cursor untouched and let the next
        // request start from the same position.
        if (failed && items.length === 0) {
            log.warn({ page, endpointId }, 'Paginated portion failed upstream — leaving cursor unadvanced');
            finish(state, { type: 'results', data: [], hasMore: true });
            return;
        }

        // Run the item pipeline on the final sliced portion (after fetchPortion's
        // cursor-sensitive slicing) so name/type extraction runs on the live path too,
        // then score it exactly as the persist path would.
        const processed = await pipeline.run(items, pipelineCtx);
        const built = buildReevDocuments(processed, dbItemProps, idProps, task.schemaMapper ?? [], { preserveItemShape });

        // Cache where the NEXT client page begins BEFORE reporting completion:
        // the pool frees this worker for another task the moment the terminal
        // message lands, and a cursor written after that could race teardown.
        await cache.setCursor(task.searchId, endpointId, page + 1, cursor);
        finish(state, { type: 'results', data: built.docs, consensus: built.consensusEntries, hasMore });
    } catch (err) {
        log.error({ err }, 'Paginated portion fetch failed');
        // Report `hasMore: true` — this is a failure, not a known end of data, so
        // the client should be able to ask for this page again.
        finish(state, { type: 'results', data: [], hasMore: true });
    }
}

interface PortionResult {
    items: Record<string, unknown>[];
    cursor: EndpointCursor;
    hasMore: boolean;
    /** True when the fetch stopped because upstream errored, not because it ran out. */
    failed: boolean;
}

/**
 * Fetches upstream pages starting at `start` (page + intra-page offset),
 * optionally discarding the first `skip` items (used to recompute a jumped-to
 * client page from the beginning), then accumulates up to `portion` parsed
 * items and reports where the next request should resume. Stops early —
 * mid-page — once the portion is satisfied, so no item is skipped or repeated.
 */
async function fetchPortion(
    wrapper: ApiWrapper,
    endpointName: string,
    schemaMapper: SchemaMapperEntry[] | undefined,
    start: EndpointCursor,
    portion: number,
    skip: number,
    log: Logger,
): Promise<PortionResult> {
    const items: Record<string, unknown>[] = [];
    let page = start.page;
    let offset = start.offset;
    let remainingSkip = Math.max(0, skip);
    let firstPage = true;
    let totalPages = 0;
    let exhausted = false;
    let failed = false;

    while (items.length < portion) {
        const resp = await fetchUpstreamPage(wrapper, endpointName, page, log);
        if (!resp || resp.status !== 200) {
            log.error({ status: resp?.status, page, endpointName }, 'Paginated fetch: non-200 response');
            // NOT `exhausted`: the source may well have more data, we just could
            // not reach it. Conflating the two poisons the next page's cursor.
            failed = true;
            break;
        }

        const parsed = await wrapper.parseResponse(resp.data, schemaMapper);
        const pageItems = (parsed?.results ?? []) as Record<string, unknown>[];
        if (parsed && typeof parsed.totalPages === 'number' && parsed.totalPages > 0) {
            totalPages = parsed.totalPages;
        }

        if (pageItems.length === 0) {
            exhausted = true;
            break;
        }

        // The first fetched page begins at `offset`; subsequent pages at 0.
        let localStart = firstPage ? offset : 0;
        firstPage = false;

        // Discard leading items still owed to the skip window (jumped-to pages).
        if (remainingSkip > 0) {
            const available = pageItems.length - localStart;
            if (remainingSkip >= available) {
                remainingSkip -= available;
                const next = wrapper.getNextPage(resp.data);
                page = next > 0 ? next : page + 1;
                offset = 0;
                if (totalPages > 0 && page > totalPages) {
                    exhausted = true;
                    break;
                }
                continue;
            }
            localStart += remainingSkip;
            remainingSkip = 0;
        }

        const need = portion - items.length;
        const slice = pageItems.slice(localStart, localStart + need);
        items.push(...slice);
        const consumed = localStart + slice.length;

        if (consumed >= pageItems.length) {
            // Whole page consumed — advance to the next page.
            const next = wrapper.getNextPage(resp.data);
            page = next > 0 ? next : page + 1;
            offset = 0;
            if (totalPages > 0 && page > totalPages) {
                exhausted = true;
                break;
            }
        } else {
            // Portion satisfied part-way through the page — resume here next time.
            offset = consumed;
            break;
        }
    }

    return { items, cursor: { page, offset, exhausted }, hasMore: !exhausted, failed };
}

/** Upstream statuses worth retrying — transient by nature. `0` is the synthetic
 *  status `GenericApiWrapper.search` returns for a network-level failure. */
const RETRYABLE_STATUSES = new Set([0, 408, 425, 429, 500, 502, 503, 504]);

/**
 * One upstream page fetch with bounded retry on transient failures.
 *
 * The persist path already backs off on these statuses
 * ({@link EndPointHandler.handleRequestMethod}); the paginated path had no
 * retry at all, so a single 429 cost the caller a whole empty page. `search()`
 * resolves rather than throws for failures, so the retryable case is turned
 * into a rejection for `retryWithBackoff` to act on.
 */
async function fetchUpstreamPage(
    wrapper: ApiWrapper,
    endpointName: string,
    page: number,
    log: Logger,
): Promise<{ status: number; data: unknown } | null> {
    try {
        return await retryWithBackoff(async () => {
            const resp = await wrapper.search(endpointName, page) as { status: number; data: unknown };
            if (resp && RETRYABLE_STATUSES.has(resp.status)) {
                throw Object.assign(new Error(`Retryable upstream status ${resp.status}`), { resp });
            }
            return resp;
        }, PORTION_FETCH_RETRIES, PORTION_FETCH_BASE_DELAY_MS);
    } catch (err) {
        log.warn({ err, page, endpointName }, 'Paginated fetch: retries exhausted');
        // Surface the last response so the caller can log the real status.
        return (err as { resp?: { status: number; data: unknown } }).resp ?? null;
    }
}
