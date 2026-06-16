import WorkerPool from '../classes/worker_pool.js';
import type { TaskHandle } from '../classes/worker_pool.js';
import os from 'node:os';
import { PluginRegistry } from '../plugins/plugin_registry.js';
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
    SearchDataEvent,
    SearchSavedEvent,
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
    private liveResults = new Map<string, Record<string, unknown>[]>();
    private readonly maxConcurrent: number = config.MAX_CONCURRENT_SEARCHES;
    private pluginRegistry: PluginRegistry;

    constructor() {
        super();
        this.pluginRegistry = new PluginRegistry(config.PLUGINS_DIR);
    }

    /**
     * Initialises worker pools for every loaded plugin.
     */
    async init(): Promise<void> {
        await this.pluginRegistry.loadAll();

        const pluginCategories = this.pluginRegistry.getApiCategories();
        for (const category of pluginCategories) {
            for (const api of category.apiList) {
                const numThreads = Math.min(api.endpoints.length, os.cpus().length);
                if (!this.apiWorkerPools[category.name]) {
                    this.apiWorkerPools[category.name] = new WorkerPool(numThreads, '../processors/api_processor.ts');
                }
            }
        }

        logger.info({ pools: Object.keys(this.apiWorkerPools) }, 'ReevEngine initialised worker pools');
    }

    /**
     * Runs a search query across all configured APIs and endpoints.
     * Resolves when all tasks are dispatched (NOT when all are complete).
     */
    search(query: string, searchIdOverride?: string): Promise<SearchResult> {
        return new Promise((resolve, reject) => {
            try {
                // Backpressure: reject if too many concurrent searches
                if (this.maxConcurrent > 0 && this.activeSearches.size >= this.maxConcurrent) {
                    reject(new Error(
                        `Too many concurrent searches (limit: ${this.maxConcurrent}). Try again later.`,
                    ));
                    return;
                }

                const searchId = searchIdOverride ?? `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
                let totalTasks = 0;
                let completedTasks = 0;
                const errors: SearchErrorEvent[] = [];
                const handles: TaskHandle[] = [];

                // Count total tasks from plugins
                const pluginCategories = this.pluginRegistry.getApiCategories();
                for (const category of pluginCategories) {
                    for (const api of category.apiList) {
                        totalTasks += api.endpoints.length;
                    }
                }

                if (totalTasks === 0) {
                    resolve({ searchId, totalTasks: 0 });
                    return;
                }

                this.activeSearches.set(searchId, { pending: totalTasks, total: totalTasks, query });
                this.searchHandles.set(searchId, handles);
                this.liveResults.set(searchId, []);
                this.emit('search:started', { searchId, query, totalTasks } satisfies SearchStartedEvent);

                // Forwards `{ type: 'saved' }` progress messages from workers
                // as `search:saved` engine events so consumers can react as
                // soon as data lands in the DB (no need to wait for endpoint
                // pagination to complete).
                const onWorkerProgress = (
                    apiName: string,
                    endPointName: string,
                    msg: unknown,
                ): void => {
                    if (!msg || typeof msg !== 'object') return;
                    const m = msg as Record<string, unknown>;
                    if (m.type === 'saved' && typeof m.count === 'number') {
                        this.emit('search:saved', {
                            searchId,
                            apiName,
                            endPointName,
                            count: m.count,
                        } satisfies SearchSavedEvent);
                    }
                };

                const onTaskComplete = (
                    endPointName: string,
                    apiName: string,
                    err: Error | null,
                    result: unknown,
                ) => {
                    completedTasks++;

                    if (err) {
                        const errorEvent: SearchErrorEvent = {
                            searchId,
                            endPointName,
                            apiName,
                            error: err,
                        };
                        errors.push(errorEvent);
                        this.emit('search:error', errorEvent);
                    } else {
                        this.emit('search:result', {
                            searchId,
                            endPointName,
                            apiName,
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
                };

                // Dispatch plugin-based tasks
                for (const category of pluginCategories) {
                    const pluginName = category.name;

                    for (const api of category.apiList) {
                        const pool = this.apiWorkerPools[pluginName];
                        if (!pool) {
                            logger.error({ apiName: pluginName }, 'No worker pool for plugin API');
                            continue;
                        }

                        const pluginConfig = this.pluginRegistry.getPluginConfig(pluginName);
                        if (!pluginConfig) {
                            logger.info({ plugin: pluginName }, 'No config found for plugin');
                            continue;
                        }

                        for (const endPoint of api.endpoints) {
                            const pluginEndpoint = this.pluginRegistry.getEndpointConfig(pluginName, endPoint.name);
                            if (!pluginEndpoint) {
                                logger.error({ plugin: pluginName, endPointName: endPoint.name }, 'No endpoint config for plugin');
                                continue;
                            }

                            const task: WorkerTask = {
                                searchId,
                                categoryName: pluginName,
                                apiName: api.name,
                                endPointName: endPoint.name,
                                baseUrl: api.baseUrl,
                                query,
                                _idProps: api._idProps,
                                schemaMapper: api.schemaMapper,
                                trustScore: api.trustScore,
                                pluginConfig,
                                pluginEndpoint,
                                persist: pluginConfig.persist !== false,
                            };

                            const handle = pool.runTask(
                                task,
                                (err, result) => {
                                    // Collect live results from persist:false plugins
                                    if (task.persist === false && result && typeof result === 'object') {
                                        const msg = result as Record<string, unknown>;
                                        if (msg.type === 'results' && Array.isArray(msg.data)) {
                                            const live = this.liveResults.get(searchId);
                                            if (live) live.push(...(msg.data as Record<string, unknown>[]));
                                        }
                                    }
                                    onTaskComplete(endPoint.name, api.name, err, result);
                                },
                                (msg) => onWorkerProgress(api.name, endPoint.name, msg),
                            );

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
     * Get and clear live results collected from persist:false plugins.
     */
    getLiveResults(searchId: string): Record<string, unknown>[] {
        const results = this.liveResults.get(searchId) ?? [];
        this.liveResults.delete(searchId);
        return results;
    }

    /**
     * Like search(), but uses streaming worker tasks so intermediate results
     * are emitted as `search:data` events in real time.
     */
    searchStream(query: string, searchIdOverride?: string): Promise<SearchResult> {
        return new Promise((resolve, reject) => {
            try {
                if (this.maxConcurrent > 0 && this.activeSearches.size >= this.maxConcurrent) {
                    reject(new Error(
                        `Too many concurrent searches (limit: ${this.maxConcurrent}). Try again later.`,
                    ));
                    return;
                }

                const searchId = searchIdOverride ?? `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
                let totalTasks = 0;
                let completedTasks = 0;
                const errors: SearchErrorEvent[] = [];
                const handles: TaskHandle[] = [];

                const pluginCategories = this.pluginRegistry.getApiCategories();
                for (const category of pluginCategories) {
                    for (const api of category.apiList) {
                        totalTasks += api.endpoints.length;
                    }
                }

                if (totalTasks === 0) {
                    resolve({ searchId, totalTasks: 0 });
                    return;
                }

                this.activeSearches.set(searchId, { pending: totalTasks, total: totalTasks, query });
                this.searchHandles.set(searchId, handles);
                this.liveResults.set(searchId, []);
                this.emit('search:started', { searchId, query, totalTasks } satisfies SearchStartedEvent);

                const onStreamMessage = (endPointName: string, apiName: string, data: unknown) => {
                    if (data && typeof data === 'object') {
                        const msg = data as Record<string, unknown>;
                        if (msg.type === 'results' && Array.isArray(msg.data)) {
                            this.emit('search:data', {
                                searchId,
                                apiName,
                                endPointName,
                                items: msg.data as Record<string, unknown>[],
                            } satisfies SearchDataEvent);
                        }
                    }
                };

                const onTaskComplete = (
                    endPointName: string,
                    apiName: string,
                    err: Error | null,
                    result: unknown,
                ) => {
                    completedTasks++;

                    if (err) {
                        const errorEvent: SearchErrorEvent = {
                            searchId,
                            endPointName,
                            apiName,
                            error: err,
                        };
                        errors.push(errorEvent);
                        this.emit('search:error', errorEvent);
                    } else {
                        this.emit('search:result', {
                            searchId,
                            endPointName,
                            apiName,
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
                };

                // Dispatch plugin-based streaming tasks
                for (const category of pluginCategories) {
                    const pluginName = category.name;

                    for (const api of category.apiList) {
                        const pool = this.apiWorkerPools[pluginName];
                        if (!pool) {
                            logger.error({ apiName: pluginName }, 'No worker pool for plugin API');
                            continue;
                        }

                        const pluginConfig = this.pluginRegistry.getPluginConfig(pluginName);
                        if (!pluginConfig) {
                            logger.info({ plugin: pluginName }, 'No config found for plugin');
                            continue;
                        }

                        for (const endPoint of api.endpoints) {
                            const pluginEndpoint = this.pluginRegistry.getEndpointConfig(pluginName, endPoint.name);
                            if (!pluginEndpoint) {
                                logger.error({ plugin: pluginName, endPointName: endPoint.name }, 'No endpoint config for plugin');
                                continue;
                            }

                            const task: WorkerTask = {
                                searchId,
                                categoryName: endPoint.category,
                                apiName: api.name,
                                endPointName: endPoint.name,
                                baseUrl: api.baseUrl,
                                query,
                                _idProps: api._idProps,
                                schemaMapper: api.schemaMapper,
                                trustScore: api.trustScore,
                                pluginConfig,
                                pluginEndpoint,
                                persist: pluginConfig.persist !== false,
                                stream: true,
                            };

                            const handle = pool.runStreamingTask(
                                task,
                                (data) => onStreamMessage(endPoint.name, api.name, data),
                                (err, result) => onTaskComplete(endPoint.name, api.name, err, result),
                            );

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
     * Reload plugins and update worker pools.
     */
    async reloadPlugins(): Promise<void> {
        const diff = await this.pluginRegistry.reload();

        // Drain and close pools for removed/modified plugins
        for (const name of [...diff.removed, ...diff.modified]) {
            const pool = this.apiWorkerPools[name];
            if (pool) {
                logger.info({ plugin: name }, 'Closing worker pool for removed/modified plugin');
                pool.close();
                delete this.apiWorkerPools[name];
            }
        }

        // Create pools for added/modified plugins
        for (const name of [...diff.added, ...diff.modified]) {
            const manifest = this.pluginRegistry.getPluginConfig(name);
            if (!manifest) continue;

            const numThreads = Math.min(manifest.endpoints.length, os.cpus().length);
            this.apiWorkerPools[name] = new WorkerPool(numThreads, '../processors/api_processor.ts');
            logger.info({ plugin: name, threads: numThreads }, 'Created worker pool for plugin');
        }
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
