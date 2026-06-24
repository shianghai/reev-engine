import type ReevEngine from '../commons/engine/reev_engine.js';
import type RabbitMQService from '../commons/services/rabbitmq_service.js';
import type { SearchEventBus } from '../commons/services/search_event_bus.js';
import type {
    SearchSavedEvent,
    SearchDataEvent,
    SearchErrorEvent,
    SearchCompleteEvent,
    SearchResultEvent,
} from '../commons/types/engine.js';
import type { SearchTaskMessage } from '../api/publisher/search_publisher.js';
import { config } from '../commons/config.js';
import logger from '../commons/utils/logger.js';

/**
 * Wires the RabbitMQ search queue to the local ReevEngine instance.
 *
 * Responsibilities:
 *   1. Consume `SearchTaskMessage`s from the queue.
 *   2. Dispatch each task to the engine using the API-provided searchId.
 *   3. Forward engine events to the Redis-backed `SearchEventBus` so the
 *      API process can react (fast-path waits, SSE streaming).
 *   4. Wait for `search:complete` before ACKing the message so RabbitMQ
 *      delivery counts reflect actual completion.
 */
export class SearchConsumer {
    constructor(
        private readonly engine: ReevEngine,
        private readonly rabbit: RabbitMQService,
        private readonly bus: SearchEventBus,
    ) {}

    async start(): Promise<void> {
        // Forward engine events to the cross-process bus once at startup.
        this.engine.on('search:saved', (evt: SearchSavedEvent) => {
            void this.bus.publish({
                type: 'saved',
                searchId: evt.searchId,
                payload: { apiName: evt.apiName, endPointName: evt.endPointName, count: evt.count },
            });
        });

        this.engine.on('search:data', (evt: SearchDataEvent) => {
            console.log('search:data event', evt);
            void this.bus.publish({
                type: 'data',
                searchId: evt.searchId,
                payload: { apiName: evt.apiName, endPointName: evt.endPointName, items: evt.items },
            });
        });

        this.engine.on('search:result', (evt: SearchResultEvent) => {
            console.log('search:result event', evt);
            void this.bus.publish({
                type: 'result',
                searchId: evt.searchId,
                payload: { apiName: evt.apiName, endPointName: evt.endPointName, items: evt.result },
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
                },
            });
        });

        await this.rabbit.consumeJson<SearchTaskMessage>(
            config.RABBITMQ_SEARCH_QUEUE,
            (msg) => this.handleSearchTask(msg),
        );

        logger.info({ queue: config.RABBITMQ_SEARCH_QUEUE }, 'SearchConsumer: listening for tasks');
    }

    private handleSearchTask(msg: SearchTaskMessage): Promise<void> {
        const { searchId, query, stream } = msg;
        logger.info({ searchId, query, stream }, 'SearchConsumer: dispatching task');

        return new Promise<void>((resolve) => {
            const onComplete = (evt: SearchCompleteEvent): void => {
                if (evt.searchId !== searchId) return;
                this.engine.removeListener('search:complete', onComplete);
                resolve();
            };
            this.engine.on('search:complete', onComplete);

            const dispatched = stream
                ? this.engine.searchStream(query, searchId)
                : this.engine.search(query, searchId);

            dispatched 
                .then(({ totalTasks }) => {
                    // If there are no tasks to run, the engine never emits
                    // `search:complete` for this searchId. Resolve manually
                    // and publish a synthetic complete event so subscribers
                    // can shut down promptly.
                    if (totalTasks === 0) {
                        this.engine.removeListener('search:complete', onComplete);
                        void this.bus.publish({
                            type: 'complete',
                            searchId,
                            payload: { query, totalTasks: 0, errorCount: 0 },
                        });
                        resolve();
                    }
                })
                .catch((err: unknown) => {
                    logger.error({ err, searchId }, 'SearchConsumer: engine dispatch failed');
                    this.engine.removeListener('search:complete', onComplete);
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
                    resolve();
                });
        });
    }
}
