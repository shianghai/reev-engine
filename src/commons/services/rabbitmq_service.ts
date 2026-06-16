import amqp, { type ChannelModel, type Channel, type ConsumeMessage } from 'amqplib';
import logger from '../utils/logger.js';
import { config } from '../config.js';

/**
 * Singleton wrapper around amqplib.
 *
 * Holds one shared connection + channel per process. Used by both the API
 * (publisher side) and the Consumer (consumer side). Provides typed helpers
 * for publishing JSON messages and registering JSON message consumers on a
 * named durable queue.
 */
export default class RabbitMQService {
    private static instance: RabbitMQService | null = null;

    private connection: ChannelModel | null = null;
    private channel: Channel | null = null;
    private ready = false;

    private constructor() {
        // private — use getInstance()
    }

    static getInstance(): RabbitMQService {
        if (!RabbitMQService.instance) {
            RabbitMQService.instance = new RabbitMQService();
        }
        return RabbitMQService.instance;
    }

    async init(): Promise<void> {
        if (this.ready && this.connection && this.channel) return;

        this.connection = await amqp.connect(config.RABBITMQ_URL);
        this.connection.on('error', (err) => {
            logger.error({ err }, 'RabbitMQ connection error');
        });
        this.connection.on('close', () => {
            this.ready = false;
            logger.warn('RabbitMQ connection closed');
        });

        this.channel = await this.connection.createChannel();
        this.channel.on('error', (err) => {
            logger.error({ err }, 'RabbitMQ channel error');
        });

        await this.channel.assertQueue(config.RABBITMQ_SEARCH_QUEUE, { durable: true });
        await this.channel.prefetch(config.RABBITMQ_PREFETCH);

        this.ready = true;
        logger.info({ url: config.RABBITMQ_URL, queue: config.RABBITMQ_SEARCH_QUEUE }, 'RabbitMQ connected');
    }

    /** Publishes a JSON-serialisable payload to the given queue (persistent). */
    publishJson(queue: string, payload: unknown): boolean {
        if (!this.channel || !this.ready) {
            throw new Error('RabbitMQService: not initialised — call init() first');
        }
        const buf = Buffer.from(JSON.stringify(payload));
        return this.channel.sendToQueue(queue, buf, {
            persistent: true,
            contentType: 'application/json',
        });
    }

    /**
     * Registers a JSON consumer on the queue. The handler receives the parsed
     * payload; resolving the returned promise ACKs the message, rejecting NACKs
     * it (no requeue — failed messages are dropped to avoid poison-pill loops).
     */
    async consumeJson<T>(
        queue: string,
        handler: (payload: T, raw: ConsumeMessage) => Promise<void>,
    ): Promise<void> {
        if (!this.channel || !this.ready) {
            throw new Error('RabbitMQService: not initialised — call init() first');
        }

        await this.channel.consume(queue, (msg) => {
            if (!msg) return;
            void this.handleMessage(msg, handler);
        });
    }

    private async handleMessage<T>(
        msg: ConsumeMessage,
        handler: (payload: T, raw: ConsumeMessage) => Promise<void>,
    ): Promise<void> {
        let payload: T;
        try {
            payload = JSON.parse(msg.content.toString('utf8')) as T;
        } catch (err) {
            logger.error({ err }, 'RabbitMQService: failed to parse message JSON — dropping');
            this.channel?.nack(msg, false, false);
            return;
        }

        try {
            await handler(payload, msg);
            this.channel?.ack(msg);
        } catch (err) {
            logger.error({ err }, 'RabbitMQService: consumer handler threw — NACKing');
            this.channel?.nack(msg, false, false);
        }
    }

    get isReady(): boolean {
        return this.ready;
    }

    async shutdown(): Promise<void> {
        try {
            if (this.channel) await this.channel.close();
        } catch (err) {
            logger.warn({ err }, 'RabbitMQService: channel close error');
        }
        try {
            if (this.connection) await this.connection.close();
        } catch (err) {
            logger.warn({ err }, 'RabbitMQService: connection close error');
        }
        this.channel = null;
        this.connection = null;
        this.ready = false;
        RabbitMQService.instance = null;
        logger.info('RabbitMQ disconnected');
    }
}
