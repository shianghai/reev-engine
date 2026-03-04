import WorkerPool from '../classes/worker_pool.js';
import os from 'node:os';
import APICategories from '../data/api_categories.js';
import { EventEmitter } from 'node:events';

/**
 * @class ReevEngine - The core search aggregation engine.
 * Creates worker pools for each API, dispatches search tasks to worker threads,
 * and emits events as results come in.
 *
 * @extends EventEmitter
 * @event search:started  - Fired when a search begins
 * @event search:result   - Fired when a single task completes (per endpoint)
 * @event search:error    - Fired when a single task errors
 * @event search:complete - Fired when ALL tasks for a search are done
 */
export default class ReevEngine extends EventEmitter {
    constructor() {
        super();
        this.apiWorkerPools = {};
        this.activeSearches = new Map(); // searchId -> { pending, total, query }
    }

    /**
     * Initialises worker pools for all configured APIs.
     * Call this once before running any searches.
     */
    init() {
        for (const category of APICategories) {
            for (const api of category.apiList) {
                const numThreads = Math.min(api.endPointNames.length, os.cpus().length);

                // Only create a pool if one doesn't already exist for this API
                if (!this.apiWorkerPools[api.name]) {
                    this.apiWorkerPools[api.name] = new WorkerPool(numThreads, '../processors/api_processor.js');
                }
            }
        }
        console.log(`[ReevEngine] Initialised worker pools for: ${Object.keys(this.apiWorkerPools).join(', ')}`);
    }

    /**
     * Runs a search query across all configured APIs and endpoints.
     *
     * @param {string} query - The search phrase.
     * @returns {Promise<{ searchId: string, totalTasks: number }>} Resolves when all tasks are dispatched (NOT when all are complete).
     */
    search(query) {
        return new Promise((resolve, reject) => {
            try {
                const searchId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
                let totalTasks = 0;
                let completedTasks = 0;
                let errors = [];

                // Count total tasks first
                for (const category of APICategories) {
                    for (const api of category.apiList) {
                        totalTasks += api.endPointNames.length;
                    }
                }

                if (totalTasks === 0) {
                    resolve({ searchId, totalTasks: 0 });
                    return;
                }

                this.activeSearches.set(searchId, { pending: totalTasks, total: totalTasks, query });
                this.emit('search:started', { searchId, query, totalTasks });

                // Dispatch tasks
                for (const category of APICategories) {
                    const categoryName = category.name;

                    for (const api of category.apiList) {
                        const pool = this.apiWorkerPools[api.name];
                        if (!pool) {
                            console.error(`[ReevEngine] No worker pool for API: ${api.name}`);
                            continue;
                        }

                        for (const endPointName of api.endPointNames) {
                            const task = {
                                categoryName,
                                apiName: api.name,
                                modulePath: api.modulePath,
                                endPointName,
                                apiKey: api.apiKey,
                                baseUrl: api.baseUrl,
                                query,
                                errorHandlerName: api.errorHandlerName,
                                responseParserName: api.responseParserName,
                                _idProps: api._idProps,
                                totalPagesGetterName: api.totalPagesGetterName,
                                currentPageGetterName: api.currentPageGetterName,
                                nextPageGetterName: api.nextPageGetterName,
                                schemaMapper: api.schemaMapper,
                                trustScore: api.trustScore || { source: 5.0, aiEnriched: 8.0, tier: 'unknown' },
                                found: false,
                            };

                            pool.runTask(task, (err, result) => {
                                completedTasks++;

                                if (err) {
                                    errors.push({ endPointName, apiName: api.name, error: err });
                                    this.emit('search:error', { searchId, endPointName, apiName: api.name, error: err });
                                } else {
                                    this.emit('search:result', { searchId, endPointName, apiName: api.name, result });
                                }

                                // Check if all tasks for this search are done
                                if (completedTasks >= totalTasks) {
                                    this.activeSearches.delete(searchId);
                                    this.emit('search:complete', { searchId, query, totalTasks, errors });
                                }
                            });
                        }
                    }
                }

                // Resolve immediately after dispatching — the caller should NOT wait for all tasks
                resolve({ searchId, totalTasks });

            } catch (error) {
                reject(error);
            }
        });
    }

    /**
     * Returns the status of an active search.
     * @param {string} searchId
     * @returns {Object|null}
     */
    getSearchStatus(searchId) {
        return this.activeSearches.get(searchId) || null;
    }

    /**
     * Shuts down all worker pools gracefully.
     */
    shutdown() {
        for (const [name, pool] of Object.entries(this.apiWorkerPools)) {
            console.log(`[ReevEngine] Closing worker pool: ${name}`);
            pool.close();
        }
        this.apiWorkerPools = {};
    }
}
