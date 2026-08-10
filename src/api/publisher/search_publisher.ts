import { randomUUID } from 'node:crypto';
import RabbitMQService from '../../commons/services/rabbitmq_service.js';
import { config } from '../../commons/config.js';
import logger from '../../commons/utils/logger.js';

/**
 * Payload published by the API to the search request queue.
 * Consumed by the consumer service which then dispatches it to ReevEngine.
 */
export interface SearchTaskMessage {
    /** Stable identifier so API + Consumer agree on the search id ahead of time. */
    searchId: string;
    /** Sanitised query string. */
    query: string;
    /** When true, consumer should run engine.searchStream() instead of engine.search(). */
    stream?: boolean;
    /**
     * Per-request persistence override. When explicitly `false`, the consumer
     * runs the search in non-persisting (live/preview) mode regardless of each
     * plugin's own `persist` flag. When omitted, plugins use their manifest
     * `persist` setting. Only ever set to `false` — a request never forces a
     * non-persistable plugin to persist.
     */
    persist?: boolean;
    /**
     * When true, run searchId-scoped distributed pagination: `pageSize` items are
     * split across the participating sources and each source resumes from its
     * cached cursor. Only meaningful together with `persist: false`.
     */
    paginate?: boolean;
    /** Total items to return for this page, split across sources. Paginated mode only. */
    pageSize?: number;
    /** 1-based page number the client requested. Each source serves its portion of this page. */
    page?: number;
    /** True on the first (page 1) request of a session — resets each source cursor. */
    fresh?: boolean;
    /** Restrict the search to these plugin (source) names. Empty/omitted = all sources. */
    sources?: string[];
    /** Wall-clock timestamp the request was accepted by the API. */
    publishedAt: number;
}

/**
 * Thin wrapper around the shared RabbitMQ service that publishes
 * search tasks to the consumer queue.
 */
export class SearchPublisher {
    constructor(private readonly rabbit: RabbitMQService = RabbitMQService.getInstance()) {}

    publish(
        query: string,
        opts: {
            stream?: boolean;
            persist?: boolean;
            /** Client-supplied id; when omitted a fresh UUID is generated. */
            searchId?: string;
            paginate?: boolean;
            pageSize?: number;
            page?: number;
            fresh?: boolean;
            sources?: string[];
        } = {},
    ): SearchTaskMessage {
        const msg: SearchTaskMessage = {
            searchId: opts.searchId ?? randomUUID(),
            query,
            stream: opts.stream === true,
            publishedAt: Date.now(),
        };
        // Only carry the override when explicitly disabling persistence.
        if (opts.persist === false) msg.persist = false;
        if (opts.paginate) {
            msg.paginate = true;
            if (typeof opts.pageSize === 'number') msg.pageSize = opts.pageSize;
            if (typeof opts.page === 'number') msg.page = opts.page;
            if (opts.fresh) msg.fresh = true;
        }
        if (opts.sources && opts.sources.length > 0) msg.sources = opts.sources;
        this.rabbit.publishJson(config.RABBITMQ_SEARCH_QUEUE, msg);
        logger.info(
            { searchId: msg.searchId, query, stream: msg.stream, persist: msg.persist, paginate: msg.paginate, pageSize: msg.pageSize, fresh: msg.fresh, sources: msg.sources },
            'Published search task',
        );
        return msg;
    }
}
