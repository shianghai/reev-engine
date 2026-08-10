import { isMainThread, parentPort } from 'node:worker_threads';
import EndPointHandler from '../classes/end_point_handler.js';
import 'dotenv/config';
import { saveResponse, getPhraseCache, buildReevDocuments } from '../utils/mongo_utils.js';
import PhraseCache from '../classes/phrase_cache.js';
import ConnectionManager from '../services/connection_manager.js';
import ReevItemSchema from '../schemas/reev_item_schema.js';
import logger from '../utils/logger.js';
import GenericApiWrapper from '../plugins/generic_wrapper.js';
import { DEFAULT_PAGE_SIZE } from '../constants.js';
import { SearchPaginationCache, type EndpointCursor } from '../services/search_pagination_cache.js';
import { buildDefaultPipeline, buildPipelineContext } from '../pipeline/index.js';
import type { Pipeline } from '../pipeline/pipeline.js';
import type { PipelineContext } from '../pipeline/types.js';
import type { Logger } from 'pino';
import type ApiWrapper from '../classes/api_wrapper.js';
import type { WorkerTask, SchemaMapperEntry } from '../types/config.js';
import type { DbItemProps } from '../types/engine.js';

/**
 * Tracks whether the worker has already signalled completion. Used to
 * suppress duplicate postMessages and to make the uncaughtException /
 * unhandledRejection handlers no-op safely after `parentPort.close()`.
 */
let portClosed = false;

function safePost(msg: unknown): void {
    if (portClosed) return;
    try {
        parentPort?.postMessage(msg);
    } catch {
        // Channel already torn down — nothing we can do.
    }
}

function safeClose(): void {
    if (portClosed) return;
    portClosed = true;
    try { parentPort?.close(); } catch { /* ignore */ }
}

process.on('uncaughtException', (err: Error) => {
    logger.error({ err }, 'Uncaught exception in worker thread');
    safePost({ err: err.message });
});

process.on('unhandledRejection', (reason: unknown) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    logger.error({ err }, 'Unhandled rejection in worker thread');
    safePost({ err: err.message });
});

if (!isMainThread && parentPort) {
    // Abort flag — set when the main thread sends { type: 'stop' }
    let stopped = false;

    parentPort.once('message', async (task: WorkerTask) => {
        const workerLog = logger.child({ searchId: task.searchId, api: task.apiName, endpoint: task.endPointName });

        // Listen for stop signal from main thread on subsequent messages
        parentPort!.on('message', (msg: unknown) => {
            if (msg && typeof msg === 'object' && (msg as Record<string, unknown>).type === 'stop') {
                stopped = true; // EndPointHandler checks this between pages and stops paginating
                workerLog.debug('Worker received stop signal');
            }
        });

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
            safePost({ err: 'Worker task missing pluginConfig/pluginEndpoint' });
            safeClose();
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

        // searchId-scoped paginated mode: fetch only this endpoint's portion,
        // resuming from (and advancing) the cursor cached for the searchId. This
        // path never persists and never runs the full pagination loop.
        if (task.paginate) {
            await runPaginatedPortion(task, wrapper, workerLog, pipeline, pipelineCtx, dbItemProps, _idProps);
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
                    const live = buildReevDocuments(data.results, dbItemProps, _idProps, schemaMapper);
                    safePost({ type: 'results', data: live.docs, consensus: live.consensusEntries });
                    const nextPage = wrapper.getNextPage(response);
                    if (nextPage > 0 && data.currentPage <= data.totalPages) {
                        endPointHandler.emit('saved', nextPage, data.totalPages);
                    }
                    return;
                }

                const result = await saveResponse(
                    data,
                    ReevItemSchema,
                    null,
                    _idProps,
                    dbItemProps,
                    phraseCacheInstance!,
                    schemaMapper,
                );

                // Notify main thread that data has been persisted to the DB.
                // This is an INTERMEDIATE message — it must not be the worker's
                // first/only message, since the pool treats first message as
                // task completion. We post `{ type: 'saved' }` which the pool
                // recognises as progress and forwards via `onProgress`.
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
            safePost('completed successfully');
            safeClose();
        }

        const endPointHandler = new EndPointHandler(
            wrapper,
            endPointName,
            responseListener,
            doneListener,
            () => stopped,
        );

        try {
            let lastPageQueried = 0;
            let totalPages = 100;

            if (shouldPersist && phraseCacheInstance) {
                const cache = await getPhraseCache(phraseCacheInstance, endPointName, apiName, query);
                lastPageQueried = cache?.cachedPhrases.get(query)?.lastPageQueried ?? 0;
                totalPages = cache?.cachedPhrases.get(query)?.totalPages ?? 5;
            }

            workerLog.debug({ lastPageQueried, totalPages }, 'Cache state');

            if (lastPageQueried !== undefined) {
                await endPointHandler.handleRequestMethod(lastPageQueried + 1, totalPages);
            } else {
                await endPointHandler.handleRequestMethod(1, totalPages || 100);
            }
        } catch (error: unknown) {
            safePost({ err: (error as Error).message });
            safeClose();
        }
    });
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
    wrapper: ApiWrapper,
    log: Logger,
    pipeline: Pipeline,
    pipelineCtx: PipelineContext,
    dbItemProps: DbItemProps,
    idProps: string[],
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
            safePost({ type: 'results', data: [], hasMore: false });
            return;
        }

        // Resolve this page's start position for the endpoint.
        let start: EndpointCursor = { page: 1, offset: 0, exhausted: false };
        let skip = 0;
        if (page > 1) {
            const cached = await cache.getCursor(task.searchId, endpointId, page);
            if (cached) {
                if (cached.exhausted) {
                    safePost({ type: 'results', data: [], hasMore: false });
                    return;
                }
                start = cached;
            } else {
                // Cache miss (jumped ahead / expired): recompute from the start by
                // discarding the items belonging to the earlier pages.
                skip = (page - 1) * portion;
            }
        }

        const { items, cursor, hasMore } = await fetchPortion(
            wrapper, task.endPointName, task.schemaMapper, start, portion, skip, log,
        );
        // Run the item pipeline on the final sliced portion (after fetchPortion's
        // cursor-sensitive slicing) so name/type extraction runs on the live path too,
        // then score it exactly as the persist path would.
        const processed = await pipeline.run(items, pipelineCtx);
        const built = buildReevDocuments(processed, dbItemProps, idProps, task.schemaMapper ?? []);
        safePost({ type: 'results', data: built.docs, consensus: built.consensusEntries, hasMore });
        // Cache where the NEXT client page begins for this endpoint.
        await cache.setCursor(task.searchId, endpointId, page + 1, cursor);
    } catch (err) {
        log.error({ err }, 'Paginated portion fetch failed');
        safePost({ type: 'results', data: [], hasMore: false });
    } finally {
        // The Redis client is shared/owned by ConnectionManager — do not disconnect.
        safeClose();
    }
}

interface PortionResult {
    items: Record<string, unknown>[];
    cursor: EndpointCursor;
    hasMore: boolean;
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

    while (items.length < portion) {
        const resp = await wrapper.search(endpointName, page) as { status: number; data: unknown };
        if (!resp || resp.status !== 200) {
            log.error({ status: resp?.status, page, endpointName }, 'Paginated fetch: non-200 response');
            exhausted = true;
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

    return { items, cursor: { page, offset, exhausted }, hasMore: !exhausted };
}
