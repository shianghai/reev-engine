import WorkerPool from '../classes/worker_pool.js';
import type { TaskHandle } from '../classes/worker_pool.js';
import os from 'node:os';
import API_CATEGORIES from '../data/api_categories.js';
import { EventEmitter } from 'node:events';
import logger from '../utils/logger.js';
import { config } from '../config.js';
import type { WorkerTask } from '../types/config.js';
import type {
    SearchResult,
    SearchStatus,
    SearchStartedEvent,
    SearchResultEvent,
    SearchErrorEvent,
    SearchCompleteEvent,
} from '../types/engine.js';

/**
 * The core search aggregation engine.
 * Creates worker pools for each API, dispatches search tasks to worker threads,
 * and emits events as results come in.
 */
export default class ReevEngine extends EventEmitter {
    private apiWorkerPools: Record<string, WorkerPool> = {};
    private activeSearches = new Map<string, SearchStatus>();
    private searchHandles = new Map<string, TaskHandle[]>();
    private readonly maxConcurrent: number = config.MAX_CONCURRENT_SEARCHES;

    /**
     * Initialises worker pools for all configured APIs.
     */
    init(): void {
        for (const category of API_CATEGORIES) {
            for (const api of category.apiList) {
                const numThreads = Math.min(api.endPointNames.length, os.cpus().length);

                if (!this.apiWorkerPools[api.name]) {
                    this.apiWorkerPools[api.name] = new WorkerPool(numThreads, '../processors/api_processor.js');
                }
            }
        }
        logger.info({ pools: Object.keys(this.apiWorkerPools) }, 'ReevEngine initialised worker pools');
    }

    /**
     * Runs a search query across all configured APIs and endpoints.
     * Resolves when all tasks are dispatched (NOT when all are complete).
     */
    search(query: string): Promise<SearchResult> {
        return new Promise((resolve, reject) => {
            try {
                // Backpressure: reject if too many concurrent searches
                if (this.maxConcurrent > 0 && this.activeSearches.size >= this.maxConcurrent) {
                    reject(new Error(
                        `Too many concurrent searches (limit: ${this.maxConcurrent}). Try again later.`,
                    ));
                    return;
                }

                const searchId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
                let totalTasks = 0;
                let completedTasks = 0;
                const errors: SearchErrorEvent[] = [];
                const handles: TaskHandle[] = [];

                // Count total tasks
                for (const category of API_CATEGORIES) {
                    for (const api of category.apiList) {
                        totalTasks += api.endPointNames.length;
                    }
                }

                if (totalTasks === 0) {
                    resolve({ searchId, totalTasks: 0 });
                    return;
                }

                this.activeSearches.set(searchId, { pending: totalTasks, total: totalTasks, query });
                this.searchHandles.set(searchId, handles);
                this.emit('search:started', { searchId, query, totalTasks } satisfies SearchStartedEvent);

                // Dispatch tasks
                for (const category of API_CATEGORIES) {
                    const categoryName = category.name;

                    for (const api of category.apiList) {
                        const pool = this.apiWorkerPools[api.name];
                        if (!pool) {
                            logger.error({ apiName: api.name }, 'No worker pool for API');
                            continue;
                        }

                        for (const endPointName of api.endPointNames) {
                            const task: WorkerTask = {
                                searchId,
                                categoryName,
                                apiName: api.name,
                                modulePath: api.modulePath,
                                endPointName,
                                apiKey: api.apiKey,
                                baseUrl: api.baseUrl,
                                query,
                                _idProps: api._idProps,
                                schemaMapper: api.schemaMapper,
                                trustScore: api.trustScore,
                            };

                            const handle = pool.runTask(task, (err, result) => {
                                completedTasks++;

                                if (err) {
                                    const errorEvent: SearchErrorEvent = {
                                        searchId,
                                        endPointName,
                                        apiName: api.name,
                                        error: err,
                                    };
                                    errors.push(errorEvent);
                                    this.emit('search:error', errorEvent);
                                } else {
                                    this.emit('search:result', {
                                        searchId,
                                        endPointName,
                                        apiName: api.name,
                                        result,
                                    } satisfies SearchResultEvent);
                                }

                                if (completedTasks >= totalTasks) {
                                    this.activeSearches.delete(searchId);
                                    this.searchHandles.delete(searchId);
                                    this.emit('search:complete', {
                                        searchId,
                                        query,
                                        totalTasks,
                                        errors,
                                    } satisfies SearchCompleteEvent);
                                }
                            });

                            handles.push(handle);
                        }
                    }
                }

                resolve({ searchId, totalTasks });
            } catch (error) {
                reject(error);
            }
        });
    }

    /**
     * Sends a stop signal to every worker still running for the given search.
     * Workers will finish their current page save and then exit gracefully.
     */
    stopSearch(searchId: string): void {
        const handles = this.searchHandles.get(searchId);
        if (!handles) return;

        logger.info({ searchId, workers: handles.length }, 'Stopping search workers');
        for (const handle of handles) {
            handle.stop();
        }
        this.searchHandles.delete(searchId);
    }

    getSearchStatus(searchId: string): SearchStatus | null {
        return this.activeSearches.get(searchId) ?? null;
    }

    shutdown(): void {
        for (const [name, pool] of Object.entries(this.apiWorkerPools)) {
            logger.info({ pool: name }, 'Closing worker pool');
            pool.close();
        }
        this.apiWorkerPools = {};
    }
}
