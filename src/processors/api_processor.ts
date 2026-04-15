import { isMainThread, parentPort } from 'node:worker_threads';
import EndPointHandler from '../classes/end_point_handler.js';
import 'dotenv/config';
import { saveResponse, getPhraseCache } from '../utils/mongo_utils.js';
import PhraseCache from '../classes/phrase_cache.js';
import ConnectionManager from '../services/connection_manager.js';
import ReevItemSchema from '../schemas/reev_item_schema.js';
import logger from '../utils/logger.js';
import type ApiWrapper from '../classes/api_wrapper.js';
import type { WorkerTask } from '../types/config.js';
import type { DbItemProps } from '../types/engine.js';

process.on('uncaughtException', (err: Error) => {
    logger.error({ err }, 'Uncaught exception in worker thread');
    parentPort?.postMessage(err);
});

if (!isMainThread && parentPort) {
    // Abort flag — set when the main thread sends { type: 'stop' }
    let stopped = false;

    parentPort.once('message', async (task: WorkerTask) => {
        const workerLog = logger.child({ searchId: task.searchId, api: task.apiName, endpoint: task.endPointName });

        // Listen for stop signal from main thread on subsequent messages
        parentPort!.on('message', (msg: unknown) => {
            if (msg && typeof msg === 'object' && (msg as Record<string, unknown>).type === 'stop') {
                stopped = true;
                workerLog.debug('Worker received stop signal');
            }
        });

        const {
            categoryName,
            apiName,
            modulePath,
            endPointName,
            apiKey,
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

        // Determine whether to use plugin-based GenericApiWrapper or legacy dynamic import
        let wrapper: ApiWrapper;

        if (task.pluginConfig && task.pluginEndpoint) {
            const { default: GenericApiWrapper } = await import('../plugins/generic_wrapper.js');
            wrapper = new GenericApiWrapper(apiKey, baseUrl, query, task.pluginEndpoint, task.pluginConfig);
        } else {
            // Legacy path: import api module dynamically — its default export is an ApiWrapper subclass
            const apiModule = await import(modulePath) as {
                default: new (apiKey: string, baseUrl: string, query: string) => ApiWrapper;
            };
            const WrapperClass = apiModule.default;
            wrapper = new WrapperClass(apiKey, baseUrl, query);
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
            if (!response) return;

            const data = await wrapper.parseResponse(response, schemaMapper);
            if (!data) return;

            if (!shouldPersist) {
                // Stream results back to main thread without saving to DB
                parentPort!.postMessage({ type: 'results', data: data.results });
                const nextPage = wrapper.getNextPage(response);
                if (nextPage > 0 && data.currentPage <= data.totalPages) {
                    endPointHandler.emit('saved', nextPage, data.totalPages);
                }
                return;
            }

            try {
                const result = await saveResponse(
                    data,
                    ReevItemSchema,
                    null,
                    _idProps,
                    dbItemProps,
                    phraseCacheInstance!,
                    schemaMapper,
                );

                // Stream results back to main thread in addition to saving
                if (shouldStream) {
                    parentPort!.postMessage({ type: 'results', data: data.results });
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
            parentPort!.postMessage('completed successfully');
            parentPort!.close();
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
            let totalPages = 5;

            if (shouldPersist && phraseCacheInstance) {
                const cache = await getPhraseCache(phraseCacheInstance, endPointName, apiName, query);
                lastPageQueried = cache?.cachedPhrases.get(query)?.lastPageQueried ?? 0;
                totalPages = cache?.cachedPhrases.get(query)?.totalPages ?? 5;
            }

            workerLog.debug({ lastPageQueried, totalPages }, 'Cache state');

            if (lastPageQueried !== undefined) {
                await endPointHandler.handleRequestMethod(lastPageQueried + 1, totalPages);
            } else {
                await endPointHandler.handleRequestMethod(1, totalPages || 5);
            }
        } catch (error: unknown) {
            parentPort!.postMessage({ err: (error as Error).message });
            parentPort!.close();
        }
    });
}
