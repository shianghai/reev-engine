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
    /** Wall-clock timestamp the request was accepted by the API. */
    publishedAt: number;
}

/**
 * Thin wrapper around the shared RabbitMQ service that publishes
 * search tasks to the consumer queue.
 */
export class SearchPublisher {
    constructor(private readonly rabbit: RabbitMQService = RabbitMQService.getInstance()) {}

    publish(query: string, opts: { stream?: boolean } = {}): SearchTaskMessage {
        const msg: SearchTaskMessage = {
            searchId: randomUUID(),
            query,
            stream: opts.stream === true,
            publishedAt: Date.now(),
        };
        this.rabbit.publishJson(config.RABBITMQ_SEARCH_QUEUE, msg);
        logger.info({ searchId: msg.searchId, query, stream: msg.stream }, 'Published search task');
        return msg;
    }
}
