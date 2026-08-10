import type { Channel } from 'amqplib';
import RabbitMQService from './rabbitmq_service.js';
import { config } from '../config.js';
import logger from '../utils/logger.js';

/**
 * Cross-process event bus for search lifecycle events.
 *
 * The consumer process holds the `ReevEngine` and emits local events
 * (`search:saved`, `search:data`, `search:error`, `search:complete`).
 * These events need to reach the API process so the HTTP layer can
 * implement fast-path waits and SSE streaming.
 *
 * The bus routes every event through a RabbitMQ **direct exchange**
 * (`config.RABBITMQ_EVENTS_EXCHANGE`) using the `searchId` as the routing key.
 * API-side subscribers create a transient, exclusive, auto-delete queue bound
 * to that routing key for the lifetime of one request and tear it down on
 * completion / disconnect.
 *
 * Delivery is at-most-once (transient, no persistence): an event published
 * before any subscriber has bound its queue is dropped — matching the previous
 * Redis pub/sub semantics.
 */

export type SearchBusEventType = 'started' | 'saved' | 'data' | 'error' | 'complete' | 'result';

export interface SearchBusEvent {
    type: SearchBusEventType;
    searchId: string;
    payload: unknown;
}

export class SearchEventBus {
    /** Dedicated channel for publishing events. */
    private publishChannel: Channel | null = null;
    private readonly exchange = config.RABBITMQ_EVENTS_EXCHANGE;

    async init(): Promise<void> {
        const rabbit = RabbitMQService.getInstance();
        await this.openPublishChannel(rabbit);
        // The publish channel dies with the connection on a broker restart —
        // re-open it after each reconnect so cross-process events keep flowing.
        rabbit.onReconnect(() => this.openPublishChannel(rabbit));
    }

    private async openPublishChannel(rabbit: RabbitMQService): Promise<void> {
        this.publishChannel = await rabbit.createChannel();
        await this.publishChannel.assertExchange(this.exchange, 'direct', { durable: false });
    }

    async publish(event: SearchBusEvent): Promise<void> {
        if (!this.publishChannel) throw new Error('SearchEventBus: not initialised');
        try {
            this.publishChannel.publish(
                this.exchange,
                event.searchId,
                Buffer.from(JSON.stringify(event)),
                { contentType: 'application/json' },
            );
        } catch (err) {
            logger.error({ err, searchId: event.searchId }, 'SearchEventBus: publish failed');
        }
    }

    /**
     * Subscribes to a single search's event stream. Returns an `unsubscribe`
     * function that cancels the consumer and closes the dedicated channel
     * (the exclusive, auto-delete queue is then removed by the broker).
     *
     * A dedicated channel + anonymous exclusive queue is created per
     * subscription so each in-flight request is fully isolated.
     */
    async subscribe(
        searchId: string,
        handler: (event: SearchBusEvent) => void,
    ): Promise<() => Promise<void>> {
        const rabbit = RabbitMQService.getInstance();
        const channel = await rabbit.createChannel();
        await channel.assertExchange(this.exchange, 'direct', { durable: false });

        const { queue } = await channel.assertQueue('', {
            exclusive: true,
            autoDelete: true,
            durable: false,
        });
        await channel.bindQueue(queue, this.exchange, searchId);

        const { consumerTag } = await channel.consume(
            queue,
            (msg) => {
                if (!msg) return;
                try {
                    const evt = JSON.parse(msg.content.toString('utf8')) as SearchBusEvent;
                    handler(evt);
                } catch (err) {
                    logger.warn({ err, searchId }, 'SearchEventBus: malformed event');
                }
            },
            { noAck: true },
        );

        return async () => {
            try {
                await channel.cancel(consumerTag);
                await channel.close();
            } catch (err) {
                logger.debug({ err }, 'SearchEventBus: unsubscribe error');
            }
        };
    }
}
