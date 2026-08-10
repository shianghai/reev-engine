import WorkerPool from '../classes/worker_pool.js';
import type { TaskHandle } from '../classes/worker_pool.js';
import os from 'node:os';
import { PluginRegistry } from '../plugins/plugin_registry.js';
import { EventEmitter } from 'node:events';
import logger from '../utils/logger.js';
import { config } from '../config.js';
import type { WorkerTask } from '../types/config.js';
import { ConsensusCollector, type ConsensusEntry } from '../quality/consensus.js';
import { applyConsensusToDocs, applyConsensusToDb } from '../quality/apply_consensus.js';
import mongoose from 'mongoose';
import dotenv from 'dotenv';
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

/** Options for {@link ReevEngine.search}. */
export interface EngineSearchOptions {
    /** Force non-persisting (live) mode when explicitly `false`. */
    persist?: boolean;
    /** Restrict the search to these plugin (category) names. Empty/omitted = all. */
    sources?: string[];
    /**
     * Enables searchId-scoped distributed pagination (live mode only): `pageSize`
     * items are split evenly across the participating source-endpoints, and each
     * serves its slice of the requested `page`. `fresh` marks page 1.
     */
    pagination?: { pageSize: number; page: number; fresh: boolean };
}

/**
 * Splits `total` items as evenly as possible across `n` buckets, handing the
 * remainder to the leading buckets. `distributePortions(30, 4)` → `[8, 8, 7, 7]`.
 */
function distributePortions(total: number, n: number): number[] {
    if (n <= 0) return [];
    const base = Math.floor(total / n);
    let remainder = total % n;
    return Array.from({ length: n }, () => base + (remainder-- > 0 ? 1 : 0));
}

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
    /**
     * Cross-source agreement fingerprints, accumulated per search. Workers can't
     * compute consensus — each one sees a single endpoint — so the engine
     * collects here and resolves once every source has reported.
     */
    private consensus = new ConsensusCollector();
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
     *
     * `opts.persist === false` forces every task into non-persisting (live)
     * mode regardless of each plugin's manifest `persist` flag. It never forces
     * persistence on — a plugin that opts out (`persist: false`) always stays live.
     */
    search(query: string, searchIdOverride?: string, opts: EngineSearchOptions = {}): Promise<SearchResult> {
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

                // Restrict to the selected sources (plugin/category names) when provided.
                const pluginCategories = this.pluginRegistry.getApiCategories().filter(
                    (c) => !opts.sources || opts.sources.length === 0 || opts.sources.includes(c.name),
                );

                // Phase 1: resolve every runnable endpoint task (after config checks)
                // so the page-size split is distributed over the real task count.
                const runnable: Array<{ task: WorkerTask; pool: WorkerPool; endPointName: string; apiName: string }> = [];
                for (const category of pluginCategories) {
                    const pluginName = category.name;
                    const pluginConfig = this.pluginRegistry.getPluginConfig(pluginName);
                    if (!pluginConfig) {
                        logger.info({ plugin: pluginName }, 'No config found for plugin');
                        continue;
                    }
                    const pool = this.apiWorkerPools[pluginName];
                    if (!pool) {
                        logger.error({ apiName: pluginName }, 'No worker pool for plugin API');
                        continue;
                    }
                    for (const api of category.apiList) {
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
                                // A per-request `persist: false` override forces live mode;
                                // otherwise the plugin's own manifest flag decides.
                                persist: opts.persist === false ? false : pluginConfig.persist !== false,
                            };
                            runnable.push({ task, pool, endPointName: endPoint.name, apiName: api.name });
                        }
                    }
                }

                totalTasks = runnable.length;
                if (totalTasks === 0) {
                    resolve({ searchId, totalTasks: 0 });
                    return;
                }

                this.activeSearches.set(searchId, { pending: totalTasks, total: totalTasks, query });
                this.searchHandles.set(searchId, handles);
                this.liveResults.set(searchId, []);
                this.consensus.open(searchId);
                this.emit('search:started', { searchId, query, totalTasks } satisfies SearchStartedEvent);

                // Whether any source in this run persists. Decides which
                // consensus pass runs at completion: a DB update or an
                // in-memory revision of the live results.
                const anyPersisted = runnable.some((r) => r.task.persist !== false);

                // Forwards `{ type: 'saved' }` progress messages from workers
                // as `search:saved` engine events so consumers can react as
                // soon as data lands in the DB (no need to wait for endpoint
                // pagination to complete). Also harvests the consensus
                // fingerprints the worker attaches to each batch.
                const onWorkerProgress = (
                    apiName: string,
                    endPointName: string,
                    msg: unknown,
                ): void => {
                    if (!msg || typeof msg !== 'object') return;
                    const m = msg as Record<string, unknown>;
                    if (m.type === 'saved' && typeof m.count === 'number') {
                        this.collectConsensus(searchId, m.consensus);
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

                        // Every source has reported, so cross-source agreement is
                        // now knowable. Refine the affected scores BEFORE
                        // announcing completion, so a consumer that reads results
                        // on `search:complete` never sees a stale single-source
                        // score for a record two sources corroborated.
                        void this.runConsensusPass(searchId, anyPersisted).finally(() => {
                            this.emit('search:complete', {
                                searchId,
                                query,
                                totalTasks,
                                errors,
                            } satisfies SearchCompleteEvent);
                        });
                    }
                };

                // Distribute the requested page size across the runnable sources.
                const paginate = opts.pagination != null && opts.persist === false;
                const portions = paginate ? distributePortions(opts.pagination!.pageSize, runnable.length) : null;

                runnable.forEach((entry, i) => {
                    if (paginate && portions) {
                        entry.task.paginate = true;
                        entry.task.pageSize = portions[i];
                        entry.task.page = opts.pagination!.page;
                        entry.task.fresh = opts.pagination!.fresh === true;
                    }

                    const handle = entry.pool.runTask(
                        entry.task,
                        (err, result) => {
                            // Collect live results from persist:false plugins
                            if (entry.task.persist === false && result && typeof result === 'object') {
                                const msg = result as Record<string, unknown>;
                                if (msg.type === 'results' && Array.isArray(msg.data)) {
                                    const live = this.liveResults.get(searchId);
                                    if (live) live.push(...(msg.data as Record<string, unknown>[]));
                                    this.collectConsensus(searchId, msg.consensus);
                                }
                            }
                            onTaskComplete(entry.endPointName, entry.apiName, err, result);
                        },
                        (msg) => onWorkerProgress(entry.apiName, entry.endPointName, msg),
                    );

                    handles.push(handle);
                });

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
        this.consensus.clear(searchId);
        return results;
    }

    // ─── Consensus ───────────────────────────────────────────────────────────

    /** Harvests the consensus fingerprints a worker attaches to a results batch. */
    private collectConsensus(searchId: string, raw: unknown): void {
        if (!Array.isArray(raw) || raw.length === 0) return;
        this.consensus.add(searchId, raw as ConsensusEntry[]);
    }

    /**
     * Resolves cross-source agreement for a finished search and applies it.
     *
     * Persisted results are updated in one bulk write; live results are revised
     * in place in `liveResults`, since nothing was written for them. Never
     * throws — a failed refinement leaves records with the single-source scores
     * they were written with, which is a degraded result, not a broken one.
     */
    private async runConsensusPass(searchId: string, persisted: boolean): Promise<void> {
        try {
            const signals = this.consensus.resolve(searchId);
            if (signals.size === 0) return;

            const live = this.liveResults.get(searchId);
            if (live && live.length > 0) {
                applyConsensusToDocs(
                    live as Array<{ id: string; quality?: Record<string, unknown>; trustScore?: number }>,
                    signals,
                    config.QUALITY_PROFILE,
                );
            }

            if (persisted && mongoose.models['reevitems']) {
                const updated = await applyConsensusToDb(
                    mongoose.model('reevitems'),
                    signals,
                    config.QUALITY_PROFILE,
                );
                if (updated > 0) {
                    logger.debug({ searchId, updated }, 'Consensus pass refined corroborated records');
                }
            }
        } catch (err) {
            logger.error({ err, searchId }, 'Consensus pass failed');
        } finally {
            // Live results are cleared by getLiveResults; for the persisted path
            // nothing else will read this bucket, so release it either way.
            if (!this.liveResults.has(searchId)) this.consensus.clear(searchId);
        }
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
                this.consensus.open(searchId);
                this.emit('search:started', { searchId, query, totalTasks } satisfies SearchStartedEvent);

                const onStreamMessage = (endPointName: string, apiName: string, data: unknown) => {
                    if (data && typeof data === 'object') {
                        const msg = data as Record<string, unknown>;
                        if (msg.type === 'results' && Array.isArray(msg.data)) {
                            this.collectConsensus(searchId, msg.consensus);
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

                        // Streamed items were already emitted, so this pass can
                        // only refine what was persisted — subscribers that kept
                        // the streamed copy should re-read to see the corroborated
                        // score.
                        void this.runConsensusPass(searchId, true).finally(() => {
                            this.emit('search:complete', {
                                searchId,
                                query,
                                totalTasks,
                                errors,
                            } satisfies SearchCompleteEvent);
                        });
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
     * Reloads environment variables.
     */
    async reloadEnv(): Promise<void> {
        let envFile = process.cwd() + '/.env';
         const result = dotenv.config({
            path: envFile,
            override: true,
        });

        if (result.error) {
            logger.error(
                {
                    err: result.error,
                    file: envFile,
                },
                'Failed to reload environment variables'
            );

            return;
        }

        logger.info(
            {
                file: envFile,
            },
            'Environment variables reloaded'
        );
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
        // An abandoned search never reaches the consensus pass, so release its
        // fingerprints here rather than letting them accumulate.
        this.consensus.clear(searchId);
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
