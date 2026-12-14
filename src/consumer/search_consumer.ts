import type ReevEngine from '../commons/engine/reev_engine.js';
import type RabbitMQService from '../commons/services/rabbitmq_service.js';
import type { SearchEventBus } from '../commons/services/search_event_bus.js';
import type {
    SearchStartedEvent,
    SearchSavedEvent,
    SearchDataEvent,
    SearchErrorEvent,
    SearchCompleteEvent,
    SearchResultEvent,
} from '../commons/types/engine.js';
import type { SearchTaskMessage, SearchQueueMessage } from '../api/publisher/search_publisher.js';
import { isStopMessage } from '../api/publisher/search_publisher.js';
import { config } from '../commons/config.js';
import logger from '../commons/utils/logger.js';
import { randomUUID } from 'node:crypto';
import { queueWaitMs } from '../commons/utils/spans.js';

/**
 * Wires the RabbitMQ search queue to the local ReevEngine instance.
 *
 * Responsibilities:
 *   1. Consume `SearchTaskMessage`s from the queue.
 *   2. Dispatch each task to the engine using the API-provided searchId.
 *   3. Forward engine events to the RabbitMQ-backed `SearchEventBus` so the
 *      API process can react (fast-path waits, SSE streaming).
 *   4. Wait for `search:complete` before ACKing the message so RabbitMQ
 *      delivery counts reflect actual completion.
 */
export class SearchConsumer {
    /** Count of successful parsed results seen per in-flight searchId. */
    private readonly successCounts = new Map<string, number>();
    /**
     * Per-MESSAGE "resolve handler promise + clean up listeners" callback.
     * Presence of an entry means that message is still un-ACKed.
     *
     * Keyed per message rather than per searchId: every page of a paginated
     * session reuses one searchId, so keying on it let a later page overwrite an
     * earlier page's entry — and the overwritten message was then never ACKed,
     * permanently consuming one of RABBITMQ_PREFETCH delivery slots.
     */
    private readonly ackHandlers = new Map<string, () => void>();
    /** searchId → the message ids currently in flight for it. */
    private readonly messagesBySearch = new Map<string, Set<string>>();

    constructor(
        private readonly engine: ReevEngine,
        private readonly rabbit: RabbitMQService,
        private readonly bus: SearchEventBus,
    ) {}

    async start(): Promise<void> {
        // Forward engine events to the cross-process bus once at startup.
        // `started` carries totalTasks so API-side waiters can resolve as soon as
        // every source has reported, instead of depending solely on `complete`.
        this.engine.on('search:started', (evt: SearchStartedEvent) => {
            void this.bus.publish({
                type: 'started',
                searchId: evt.searchId,
                payload: { totalTasks: evt.totalTasks },
            });
        });

        this.engine.on('search:saved', (evt: SearchSavedEvent) => {
            void this.bus.publish({
                type: 'saved',
                searchId: evt.searchId,
                payload: { apiName: evt.apiName, endPointName: evt.endPointName, count: evt.count },
            });
            // A persisted page = one successfully parsed result.
            this.recordSuccess(evt.searchId);
        });

        this.engine.on('search:data', (evt: SearchDataEvent) => {
            void this.bus.publish({
                type: 'data',
                searchId: evt.searchId,
                payload: { apiName: evt.apiName, endPointName: evt.endPointName, source: evt.source, items: evt.items },
            });
            // Streamed page (persist:false). NOTE: a stream:true && persist:true
            // plugin emits both `saved` and `data` per page, so it counts twice
            // here — acceptable for this best-effort limit.
            this.recordSuccess(evt.searchId);
        });

        this.engine.on('search:result', (evt: SearchResultEvent) => {
            void this.bus.publish({
                type: 'result',
                searchId: evt.searchId,
                payload: { apiName: evt.apiName, endPointName: evt.endPointName, source: evt.source, items: evt.result },
            });
        });

        this.engine.on('search:error', (evt: SearchErrorEvent) => {
            void this.bus.publish({
                type: 'error',
                searchId: evt.searchId,
                payload: {
                    apiName: evt.apiName,
                    endPointName: evt.endPointName,
                    error: evt.error instanceof Error ? evt.error.message : String(evt.error),
                },
            });
        });

        this.engine.on('search:complete', (evt: SearchCompleteEvent) => {
            void this.bus.publish({
                type: 'complete',
                searchId: evt.searchId,
                payload: {
                    query: evt.query,
                    totalTasks: evt.totalTasks,
                    errorCount: evt.errors.length,
                    truncated: evt.truncated === true,
                },
            });
        });


        // Start from a clean slate: drop any messages left on the queue from a
        // previous run (queued-but-undelivered, or requeued after an unclean
        // shutdown) so the consumer never re-processes stale searches on start.
        const purged = await this.rabbit.purgeQueue(config.RABBITMQ_SEARCH_QUEUE);
        if (purged > 0) {
            logger.warn({ queue: config.RABBITMQ_SEARCH_QUEUE, purged }, 'SearchConsumer: cleared stale queued messages on startup');
        }

        await this.rabbit.consumeJson<SearchQueueMessage>(
            config.RABBITMQ_SEARCH_QUEUE,
            (msg) => {
                // A stop control asks the engine to abandon an in-flight search
                // whose caller has already been answered. ACK immediately — it
                // carries no work of its own.
                if (isStopMessage(msg)) {
                    logger.debug({ searchId: msg.searchId }, 'SearchConsumer: stop requested');
                    this.engine.stopSearch(msg.searchId);
                    return Promise.resolve();
                }
                return this.handleSearchTask(msg);
            },
        );

        logger.info({ queue: config.RABBITMQ_SEARCH_QUEUE }, 'SearchConsumer: listening for tasks');
    }

    /**
     * Drains all in-flight searches ahead of shutdown: settling each pending
     * search resolves its handler promise, which ACKs the underlying RabbitMQ
     * message so it is not redelivered — and re-run — on the next startup.
     *
     * Call after {@link RabbitMQService.cancelConsumers} (so no new tasks arrive)
     * and before {@link RabbitMQService.shutdown} (so the ACK frames flush before
     * the channel closes).
     */
    async stop(): Promise<void> {
        const pending = [...this.ackHandlers.values()];
        if (pending.length === 0) return;

        logger.info({ count: pending.length }, 'SearchConsumer: acking in-flight searches before shutdown');
        for (const settle of pending) settle();

        // Yield once so the RabbitMQService message handler runs its
        // `channel.ack()` for each just-resolved search before the caller
        // closes the connection.
        await new Promise<void>((resolve) => setImmediate(resolve));
    }

    private handleSearchTask(msg: SearchTaskMessage): Promise<void> {
        const { searchId, query, stream, persist, paginate, pageSize, page, fresh, sources } = msg;
        // How long the task sat in the queue. `publishedAt` has been written by
        // the publisher since day one and never read by anything until now.
        const queueWait = queueWaitMs(msg.publishedAt);
        logger.info(
            { searchId, query, stream, persist, paginate, pageSize, page, fresh, sources, queueWaitMs: queueWait },
            'SearchConsumer: dispatching task',
        );

        // Identifies THIS delivery. Two pages of one session share a searchId but
        // are separate messages, each needing its own ACK.
        const messageId = randomUUID();

        return new Promise<void>((resolve) => {
            // Shared teardown: stop listening for completion, forget the message,
            // then resolve (which ACKs the RabbitMQ message). Idempotent.
            const settle = (): void => {
                if (!this.ackHandlers.has(messageId)) return;
                this.engine.removeListener('search:complete', onComplete);
                this.ackHandlers.delete(messageId);

                const siblings = this.messagesBySearch.get(searchId);
                siblings?.delete(messageId);
                if (siblings && siblings.size === 0) {
                    this.messagesBySearch.delete(searchId);
                    this.successCounts.delete(searchId);
                }
                resolve();
            };

            const onComplete = (evt: SearchCompleteEvent): void => {
                if (evt.searchId !== searchId) return;
                settle();
            };
            this.engine.on('search:complete', onComplete);

            // Allow `recordSuccess` to ACK early once the success limit is hit.
            this.ackHandlers.set(messageId, settle);
            let siblings = this.messagesBySearch.get(searchId);
            if (!siblings) {
                siblings = new Set<string>();
                this.messagesBySearch.set(searchId, siblings);
            }
            siblings.add(messageId);

            const searchOpts: Parameters<typeof this.engine.search>[2] = { persist };
            if (sources && sources.length > 0) searchOpts.sources = sources;
            // `shallow` fetches one page per source — what an interactive search
            // actually needs. `full` keeps the exhaustive crawl for background
            // and admin runs.
            if (msg.depth === 'shallow') searchOpts.maxPages = 1;
            if (typeof msg.targetCount === 'number' && msg.targetCount > 0) searchOpts.targetCount = msg.targetCount;
            if (msg.refresh === true) searchOpts.refresh = true;
            if (paginate) {
                searchOpts.pagination = { pageSize: pageSize ?? 0, page: page ?? 1, fresh: fresh === true };
            }

            const dispatched = stream
                ? this.engine.searchStream(query, searchId)
                : this.engine.search(query, searchId, searchOpts);

            dispatched 
                .then(({ totalTasks }) => {
                    // If there are no tasks to run, the engine never emits
                    // `search:complete` for this searchId. Resolve manually
                    // and publish a synthetic complete event so subscribers
                    // can shut down promptly.
                    if (totalTasks === 0) {
                        void this.bus.publish({
                            type: 'complete',
                            searchId,
                            payload: { query, totalTasks: 0, errorCount: 0 },
                        });
                        settle();
                    }
                })
                .catch((err: unknown) => {
                    logger.error({ err, searchId }, 'SearchConsumer: engine dispatch failed');
                    void this.bus.publish({
                        type: 'error',
                        searchId,
                        payload: { error: err instanceof Error ? err.message : String(err) },
                    });
                    void this.bus.publish({
                        type: 'complete',
                        searchId,
                        payload: { query, totalTasks: 0, errorCount: 1 },
                    });
                    settle();
                });
        });
    }

    /**
     * Records one successfully parsed result for `searchId`. Once the count
     * reaches `SEARCH_SUCCESS_ACK_LIMIT`, the current search message is ACKed
     * (dropped from the queue) and its remaining workers are stopped, so the
     * message is never re-consumed on a later restart.
     */
    private recordSuccess(searchId: string): void {
        const limit = config.SEARCH_SUCCESS_ACK_LIMIT;
        if (limit <= 0) return; // feature disabled

        const messageIds = this.messagesBySearch.get(searchId);
        if (!messageIds || messageIds.size === 0) return; // already ACKed — ignore late events

        const next = (this.successCounts.get(searchId) ?? 0) + 1;
        this.successCounts.set(searchId, next);
        if (next < limit) return;

        logger.info({ searchId, limit }, 'SearchConsumer: success limit reached — acking & stopping');
        this.engine.stopSearch(searchId);
        // Tell API fast-path / SSE subscribers this search is done.
        void this.bus.publish({
            type: 'complete',
            searchId,
            payload: { query: '', totalTasks: next, errorCount: 0, truncated: true },
        });
        // Resolve every in-flight message for this searchId → RabbitMQ ACK +
        // map cleanup. Copy first: each settle() mutates the set.
        for (const messageId of [...messageIds]) {
            this.ackHandlers.get(messageId)?.();
        }
    }
}
