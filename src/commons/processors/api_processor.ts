import { isMainThread, parentPort } from 'node:worker_threads';
import EndPointHandler from '../classes/end_point_handler.js';
import 'dotenv/config';
import { saveResponse, getPhraseCache } from '../utils/mongo_utils.js';
import PhraseCache from '../classes/phrase_cache.js';
import ConnectionManager from '../services/connection_manager.js';
import ReevItemSchema from '../schemas/reev_item_schema.js';
import logger from '../utils/logger.js';
import GenericApiWrapper from '../plugins/generic_wrapper.js';
import type ApiWrapper from '../classes/api_wrapper.js';
import type { WorkerTask } from '../types/config.js';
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
                stopped = false; //TODO: change later to true and ensure all loops/checks respect this flag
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

                if (!shouldPersist) {
                    // Stream results back to main thread without saving to DB
                    safePost({ type: 'results', data: data.results });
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
                    safePost({ type: 'saved', count: savedCount });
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
                workerLog.error({ error }, 'Error in worker responseListener');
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
