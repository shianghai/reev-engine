/**
 * Background entity refresher.
 *
 * A periodic job, independent of the API. Each tick, under a Redis leader
 * lock, it finds entities whose `fetchedAt` has aged past their plugin's
 * `trustScore.refreshIntervalHours` and refreshes them in-process (bounded by
 * `REFRESHER_CONCURRENCY`), by the cheapest strategy their source supports
 * (detail endpoint → recrawl → phrase re-search), writing through
 * `persistBatch(..., { mode: 'refresh' })`.
 *
 * Nothing consumes from a queue and nothing in the API triggers it. The only
 * RabbitMQ use is the last-resort phrase re-search, which publishes a normal
 * search task for the search consumer.
 */

import { randomUUID } from 'node:crypto';
import mongoose, { type Model } from 'mongoose';
import { config } from '../commons/config.js';
import logger from '../commons/utils/logger.js';
import { SpanRecorder } from '../commons/utils/spans.js';
import { normaliseKey } from '../commons/quality/consensus.js';
import { buildReevDocuments } from '../commons/utils/mongo_utils.js';
import { persistBatch, isRefreshProtected } from '../commons/entity/entity_repository.js';
import { buildDefaultPipeline, buildPipelineContext } from '../commons/pipeline/index.js';
import GenericApiWrapper, { type DetailResult } from '../commons/plugins/generic_wrapper.js';
import type { PluginRegistry } from '../commons/plugins/plugin_registry.js';
import type { PluginEndpoint, PluginManifest } from '../commons/plugins/types.js';
import type RabbitMQService from '../commons/services/rabbitmq_service.js';
import type ConnectionManager from '../commons/services/connection_manager.js';
import { SearchPublisher } from '../api/publisher/search_publisher.js';
import type { WorkerTask } from '../commons/types/config.js';
import type { DbItemProps } from '../commons/types/engine.js';
import { ENTITY_MODEL } from '../commons/constants.js';
import { strategyChain, resolveStrategy } from './strategies.js';
import { buildStaleQuery, backoffMs } from './schedule.js';
import type { RefreshJob } from './types.js';

export const LEADER_LOCK_KEY = 'refresher:leader';
/** An entity claimed this tick is not picked up again for this long (covers a crashed or overlapping tick). */
const CLAIM_MS = 15 * 60_000;
/** After asking for a phrase re-search, leave the entity alone this long to let the consumer re-sight it. */
const SEARCH_PARK_MS = 60 * 60_000;
const HOUR_MS = 3_600_000;

type Redis = ReturnType<ConnectionManager['getRedisClient']>;

export interface RefresherDeps {
    registry: PluginRegistry;
    rabbit: RabbitMQService;
    redis: Redis;
    /** Defaults to the registered `entities` model. */
    model?: Model<any>;
}

type Outcome = 'refreshed' | 'checked' | 'gone' | 'requested' | 'failed' | 'skipped';

interface StoredEntity extends Record<string, unknown> {
    _id: unknown;
    sourceName?: string;
    sourceEndpoint?: string;
    searchPhrase?: string;
    url?: string;
    identityKeys?: string[];
    review?: { state?: string };
    refreshFailures?: number;
}

export class EntityRefresher {
    private readonly registry: PluginRegistry;
    private readonly redis: Redis;
    private readonly publisher: SearchPublisher;
    private readonly instanceId = randomUUID();
    private timer: ReturnType<typeof setInterval> | null = null;
    private ticking = false;
    private modelOverride: Model<any> | undefined;

    /** Outcomes of the current tick, for its summary log. */
    private counters: Record<Outcome, number> = {
        refreshed: 0, checked: 0, gone: 0, requested: 0, failed: 0, skipped: 0,
    };

    constructor(deps: RefresherDeps) {
        this.registry = deps.registry;
        this.redis = deps.redis;
        this.modelOverride = deps.model;
        this.publisher = new SearchPublisher(deps.rabbit);
    }

    private get model(): Model<any> {
        return this.modelOverride ?? mongoose.model(ENTITY_MODEL);
    }

    // ─── Lifecycle ───────────────────────────────────────────────────────

    async start(): Promise<void> {
        this.timer = setInterval(() => void this.tick(), config.REFRESHER_TICK_MS);
        void this.tick();
        logger.info({ tickMs: config.REFRESHER_TICK_MS, batch: config.REFRESHER_BATCH }, 'EntityRefresher: started');
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }

    // ─── Scheduler ───────────────────────────────────────────────────────

    /** Refresh interval for a plugin: its declared window, else the configured default. */
    intervalHoursFor(manifest: PluginManifest): number {
        const declared = manifest.trustScore?.refreshIntervalHours;
        return typeof declared === 'number' && declared > 0 ? declared : config.REFRESHER_DEFAULT_INTERVAL_HOURS;
    }

    /** Takes the leader lock for this tick. Only one instance wins per tick. */
    private async acquireLeadership(): Promise<boolean> {
        try {
            const ttl = Math.max(1_000, Math.floor(config.REFRESHER_TICK_MS * 0.8));
            const res = await this.redis.set(LEADER_LOCK_KEY, this.instanceId, { NX: true, PX: ttl });
            return res === 'OK';
        } catch (err) {
            logger.warn({ err }, 'EntityRefresher: leader lock unavailable — skipping tick');
            return false;
        }
    }

    async tick(): Promise<void> {
        if (this.ticking) return;
        this.ticking = true;
        try {
            if (!(await this.acquireLeadership())) return;

            const now = new Date();
            let budget = config.REFRESHER_BATCH;
            let scanned = 0;
            this.counters = { refreshed: 0, checked: 0, gone: 0, requested: 0, failed: 0, skipped: 0 };
            const jobs: RefreshJob[] = [];

            for (const name of this.registry.getPluginNames()) {
                if (budget <= 0) break;
                const manifest = this.registry.getPluginConfig(name);
                if (!manifest || manifest.enabled === false) continue;

                const rows = await this.model
                    .find(buildStaleQuery(manifest.displayName, this.intervalHoursFor(manifest), now))
                    .sort({ fetchedAt: 1 })
                    .limit(budget)
                    .select({ _id: 1, url: 1, sourceEndpoint: 1 })
                    .lean()
                    .exec() as unknown as StoredEntity[];
                if (rows.length === 0) continue;
                scanned += rows.length;
                budget -= rows.length;

                // Claim first so an overlapping tick (or another instance) skips these.
                await this.model.updateMany(
                    { _id: { $in: rows.map((r) => r._id) } },
                    { $set: { nextRefreshAt: new Date(now.getTime() + CLAIM_MS) } },
                );

                for (const row of rows) {
                    const endpoint = this.registry.getEndpointConfig(manifest.name, row.sourceEndpoint ?? '');
                    jobs.push({
                        entityId: String(row._id),
                        sourceName: manifest.displayName,
                        strategy: resolveStrategy(row, manifest, endpoint),
                    });
                }
            }

            await this.runJobs(jobs);

            logger.info({ scanned, ...this.counters }, 'EntityRefresher: tick');
        } catch (err) {
            logger.error({ err }, 'EntityRefresher: tick failed');
        } finally {
            this.ticking = false;
        }
    }

    // ─── Executor ────────────────────────────────────────────────────────

    /** Runs jobs with at most `REFRESHER_CONCURRENCY` in flight; stops taking new ones once {@link stop} is called. */
    private async runJobs(jobs: RefreshJob[]): Promise<void> {
        let next = 0;
        const worker = async (): Promise<void> => {
            while (this.timer && next < jobs.length) {
                await this.handle(jobs[next++]!);
            }
        };
        const width = Math.max(1, Math.min(config.REFRESHER_CONCURRENCY, jobs.length));
        await Promise.all(Array.from({ length: width }, worker));
    }

    /** Never rejects: the failure is already recorded on the entity and must not abort the rest of the tick. */
    async handle(job: RefreshJob): Promise<void> {
        let outcome: Outcome = 'failed';
        try {
            outcome = await this.refreshOne(job);
        } catch (err) {
            logger.error({ err, entityId: job.entityId }, 'EntityRefresher: refresh crashed');
        }
        this.counters[outcome]++;
    }

    private manifestByDisplayName(displayName: string | undefined): PluginManifest | undefined {
        for (const name of this.registry.getPluginNames()) {
            const manifest = this.registry.getPluginConfig(name);
            if (manifest && manifest.displayName === displayName) return manifest;
        }
        return undefined;
    }

    async refreshOne(msg: RefreshJob): Promise<Outcome> {
        const spans = new SpanRecorder(`refresh-${msg.entityId}`, msg.sourceName);
        spans.start('total');
        try {
            const entity = await spans.time('db_read', () =>
                this.model.findById(msg.entityId).lean().exec()) as unknown as StoredEntity | null;
            if (!entity) return 'skipped';

            const now = new Date();
            const manifest = this.manifestByDisplayName(entity.sourceName ?? msg.sourceName);
            if (!manifest) return this.fail(entity, 'plugin not loaded');
            const interval = this.intervalHoursFor(manifest);

            // A reviewer's data is never overwritten, so there is nothing to fetch:
            // record the check and park it for another interval.
            if (isRefreshProtected(entity.review?.state)) {
                spans.tag('strategy', 'protected');
                await this.setState(entity, { lastCheckedAt: now, nextRefreshAt: new Date(now.getTime() + interval * HOUR_MS) });
                return 'checked';
            }

            const endpoint = this.registry.getEndpointConfig(manifest.name, entity.sourceEndpoint ?? '');
            if (!endpoint) return this.fail(entity, `endpoint "${entity.sourceEndpoint}" not found`);

            const chain = strategyChain(entity, manifest, endpoint);
            const first = msg.strategy === 'auto' ? 0 : Math.max(0, chain.indexOf(msg.strategy));

            for (const strategy of chain.slice(first)) {
                spans.tag('strategy', strategy);

                if (strategy === 'search') return await this.requestResearch(entity, manifest);

                let result: DetailResult;
                try {
                    const wrapper = new GenericApiWrapper(
                        '', manifest.baseUrl, entity.searchPhrase ?? '', endpoint, manifest,
                    );
                    result = await spans.time(strategy, () => strategy === 'detail'
                        ? wrapper.fetchDetail(endpoint.name, entity)
                        : wrapper.recrawl(entity));
                } catch (err) {
                    return this.fail(entity, err);
                }

                if (result.status === 'unsupported') continue;

                if (result.status === 'gone') {
                    await this.setState(entity, {
                        status: 'unknown',
                        lastCheckedAt: now,
                        nextRefreshAt: new Date(now.getTime() + interval * HOUR_MS),
                    });
                    return 'gone';
                }

                try {
                    await spans.time('persist', () => this.persistRefreshed(entity, manifest, endpoint, result.data.results, now));
                } catch (err) {
                    return this.fail(entity, err);
                }
                return 'refreshed';
            }

            return this.fail(entity, 'no applicable strategy');
        } finally {
            spans.end('total');
            spans.flush({ entityId: msg.entityId });
        }
    }

    /** Runs a fetched record through the normal pipeline and writes it in refresh mode. */
    private async persistRefreshed(
        entity: StoredEntity,
        manifest: PluginManifest,
        endpoint: PluginEndpoint,
        results: Record<string, unknown>[],
        now: Date,
    ): Promise<void> {
        const category = this.registry.getApiCategories().find((c) => c.name === manifest.name);
        const api = category?.apiList[0];
        if (!api) throw new Error(`plugin "${manifest.name}" has no API config`);

        const schemaMapper = endpoint.schemaMapper ?? api.schemaMapper;
        const task: WorkerTask = {
            searchId: `refresh-${String(entity._id)}`,
            categoryName: manifest.name,
            apiName: api.name,
            endPointName: endpoint.name,
            baseUrl: api.baseUrl,
            query: entity.searchPhrase ?? '',
            _idProps: api._idProps,
            schemaMapper,
            trustScore: api.trustScore,
            pluginConfig: manifest,
            pluginEndpoint: endpoint,
            persist: true,
            refresh: true,
        };
        const dbItemProps: DbItemProps = {
            category: manifest.name,
            sourceName: api.name,
            sourceUrl: api.baseUrl,
            sourceEndpoint: endpoint.name,
            searchPhrase: entity.searchPhrase ?? '',
            trustScore: api.trustScore,
        };
        const preserveItemShape = !!endpoint.transformer && endpoint.transformer !== 'schemaMapper';

        const processed = await buildDefaultPipeline().run(results, buildPipelineContext(task));
        const { docs } = buildReevDocuments(processed, dbItemProps, api._idProps, schemaMapper, {
            preserveItemShape,
            fetchedAt: now,
        });
        const doc = docs[0];
        if (!doc) throw new Error('refresh produced no document');

        // Guarantee the write lands on THIS entity: sharing one of its stored
        // identity keys is what makes `persistBatch` treat it as a match.
        doc['identityKeys'] = [...new Set([...(entity.identityKeys ?? []), ...((doc['identityKeys'] as string[] | undefined) ?? [])])];

        const { matched } = await persistBatch(this.model as never, [doc as never], { mode: 'refresh' });
        if (matched < 1) throw new Error('refreshed record did not match the stored entity');
    }

    /** Last-resort strategy: ask the search consumer to re-run the phrase in refresh mode. */
    private async requestResearch(entity: StoredEntity, manifest: PluginManifest): Promise<Outcome> {
        const phrase = entity.searchPhrase;
        if (!phrase) return this.fail(entity, 'no search phrase to re-run');

        try {
            // One re-search per phrase per tick, however many of its entities are stale.
            const ttl = Math.max(30, Math.ceil(config.REFRESHER_TICK_MS / 1000));
            const claimed = await this.redis.set(
                `refresher:phrase:${manifest.name}:${normaliseKey(phrase)}`, '1', { NX: true, EX: ttl },
            );
            if (claimed === 'OK') {
                this.publisher.publish(phrase, {
                    searchId: randomUUID(),
                    depth: 'full',
                    refresh: true,
                    sources: [manifest.name],
                });
            }
        } catch (err) {
            return this.fail(entity, err);
        }

        await this.setState(entity, {
            lastCheckedAt: new Date(),
            nextRefreshAt: new Date(Date.now() + SEARCH_PARK_MS),
        });
        return 'requested';
    }

    private async setState(entity: StoredEntity, set: Record<string, unknown>): Promise<void> {
        await this.model.updateOne({ _id: entity._id }, { $set: set });
    }

    /** Records a failed refresh and parks the entity for an exponentially growing delay. */
    private async fail(entity: StoredEntity, reason: unknown): Promise<Outcome> {
        const failures = (entity.refreshFailures ?? 0) + 1;
        const now = Date.now();
        logger.warn(
            { entityId: String(entity._id), failures, reason: reason instanceof Error ? reason.message : String(reason) },
            'EntityRefresher: refresh failed',
        );
        try {
            await this.setState(entity, {
                refreshFailures: failures,
                lastCheckedAt: new Date(now),
                nextRefreshAt: new Date(now + backoffMs(failures)),
            });
        } catch (err) {
            logger.error({ err }, 'EntityRefresher: could not record refresh failure');
        }
        return 'failed';
    }
}
