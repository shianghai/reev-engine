import amqp, { type ChannelModel, type Channel, type ConsumeMessage } from 'amqplib';
import logger from '../utils/logger.js';
import { config } from '../config.js';

/**
 * Thrown when a queue operation is attempted while the broker connection is
 * down (initial connect not yet done, or a reconnect in progress). Carries an
 * HTTP `status` so the API error handler surfaces a 503 instead of a 500.
 */
export class RabbitMQUnavailableError extends Error {
    readonly status = 503;
    constructor(message = 'RabbitMQService: broker connection unavailable') {
        super(message);
        this.name = 'RabbitMQUnavailableError';
    }
}

/** A durable consumer registration, replayed on the fresh channel after reconnect. */
interface ConsumerRegistration {
    queue: string;
    handler: (payload: unknown, raw: ConsumeMessage) => Promise<void>;
    /** Broker-assigned tag for the currently active consumer, if any. */
    consumerTag?: string;
}

const MIN_RECONNECT_MS = 1_000;
const MAX_RECONNECT_MS = 30_000;

/**
 * Singleton wrapper around amqplib.
 *
 * Holds one shared connection + channel per process. Used by both the API
 * (publisher side) and the Consumer (consumer side). Provides typed helpers
 * for publishing JSON messages and registering JSON message consumers on a
 * named durable queue.
 *
 * The connection self-heals: if the broker drops the connection (restart,
 * network blip, idle timeout), the service reconnects with exponential backoff,
 * re-asserts the work queue, replays every registered consumer, and fires
 * `onReconnect` listeners so dependents (e.g. the event bus) can re-open their
 * own channels. Until a reconnect succeeds, queue operations throw
 * {@link RabbitMQUnavailableError} (HTTP 503) rather than latching a permanent
 * failure.
 */
export default class RabbitMQService {
    private static instance: RabbitMQService | null = null;

    private connection: ChannelModel | null = null;
    private channel: Channel | null = null;
    private ready = false;

    /** Set during an intentional shutdown so the `close` handler skips reconnect. */
    private closing = false;
    private reconnectDelayMs = 0;
    private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    /** Consumer registrations replayed on the fresh channel after every reconnect. */
    private readonly consumers: ConsumerRegistration[] = [];
    /** Callbacks fired after a successful reconnect (e.g. event bus re-init). */
    private readonly reconnectListeners = new Set<() => Promise<void> | void>();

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
        await this.connect();
    }

    /**
     * Registers a callback fired after each successful reconnect. Dependents
     * whose channels die with the connection (e.g. the event bus publish
     * channel) use this to re-establish them. Idempotent per callback.
     */
    onReconnect(listener: () => Promise<void> | void): void {
        this.reconnectListeners.add(listener);
    }

    /** Establishes the connection + work-queue channel and marks the service ready. */
    private async connect(): Promise<void> {
        this.connection = await amqp.connect(config.RABBITMQ_URL);
        this.connection.on('error', (err) => {
            logger.error({ err }, 'RabbitMQ connection error');
        });
        this.connection.on('close', () => {
            this.ready = false;
            if (this.closing) return;
            logger.warn('RabbitMQ connection closed — scheduling reconnect');
            this.scheduleReconnect();
        });

        this.channel = await this.connection.createChannel();
        this.channel.on('error', (err) => {
            logger.error({ err }, 'RabbitMQ channel error');
        });

        await this.channel.assertQueue(config.RABBITMQ_SEARCH_QUEUE, { durable: true });
        await this.channel.prefetch(config.RABBITMQ_PREFETCH);

        this.ready = true;
        this.reconnectDelayMs = 0;
        logger.info({ url: config.RABBITMQ_URL, queue: config.RABBITMQ_SEARCH_QUEUE }, 'RabbitMQ connected');
    }

    private scheduleReconnect(): void {
        if (this.closing || this.reconnectTimer) return;
        this.reconnectDelayMs = this.reconnectDelayMs === 0
            ? MIN_RECONNECT_MS
            : Math.min(this.reconnectDelayMs * 2, MAX_RECONNECT_MS);
        const delay = this.reconnectDelayMs;
        logger.warn({ delayMs: delay }, 'RabbitMQ: reconnect scheduled');
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            void this.reconnect();
        }, delay);
    }

    private async reconnect(): Promise<void> {
        if (this.closing) return;
        try {
            await this.connect();
            await this.replayConsumers();
            await this.fireReconnectListeners();
            logger.info('RabbitMQ: reconnected — consumers and listeners restored');
        } catch (err) {
            logger.error({ err }, 'RabbitMQ: reconnect attempt failed — will retry');
            this.scheduleReconnect();
        }
    }

    private async replayConsumers(): Promise<void> {
        for (const reg of this.consumers) {
            await this.registerConsumer(reg);
        }
    }

    private async fireReconnectListeners(): Promise<void> {
        for (const listener of this.reconnectListeners) {
            try {
                await listener();
            } catch (err) {
                logger.error({ err }, 'RabbitMQ: reconnect listener failed');
            }
        }
    }

    /**
     * Creates a fresh channel on the shared connection. Used by the event bus
     * to own dedicated publish/subscribe channels independent of the work-queue
     * channel (and its prefetch settings). Callers are responsible for closing
     * the channel when done.
     */
    async createChannel(): Promise<Channel> {
        if (!this.connection || !this.ready) {
            throw new RabbitMQUnavailableError();
        }
        return this.connection.createChannel();
    }

    /** Publishes a JSON-serialisable payload to the given queue (persistent). */
    publishJson(queue: string, payload: unknown): boolean {
        if (!this.channel || !this.ready) {
            throw new RabbitMQUnavailableError();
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
     *
     * The registration is retained and automatically re-applied to the fresh
     * channel after a broker reconnect.
     */
    async consumeJson<T>(
        queue: string,
        handler: (payload: T, raw: ConsumeMessage) => Promise<void>,
    ): Promise<void> {
        if (!this.channel || !this.ready) {
            throw new RabbitMQUnavailableError();
        }
        const reg: ConsumerRegistration = {
            queue,
            handler: handler as ConsumerRegistration['handler'],
        };
        this.consumers.push(reg);
        await this.registerConsumer(reg);
    }

    private async registerConsumer(reg: ConsumerRegistration): Promise<void> {
        if (!this.channel) throw new RabbitMQUnavailableError();
        const { consumerTag } = await this.channel.consume(reg.queue, (msg) => {
            if (!msg) return;
            void this.handleMessage(msg, reg.handler);
        });
        reg.consumerTag = consumerTag;
    }

    /**
     * Removes every message currently sitting on `queue` (including ones
     * requeued after an unclean shutdown). Returns the number purged. Used at
     * startup so the consumer never re-processes stale searches from a prior run.
     */
    async purgeQueue(queue: string): Promise<number> {
        if (!this.channel || !this.ready) {
            throw new RabbitMQUnavailableError();
        }
        const { messageCount } = await this.channel.purgeQueue(queue);
        return messageCount;
    }

    /**
     * Cancels every active consumer so the broker stops delivering new messages.
     * Messages already delivered but not yet ACKed remain owned by this channel
     * and can still be ACKed before {@link shutdown} closes it — letting callers
     * drain in-flight work cleanly instead of having it redelivered on restart.
     */
    async cancelConsumers(): Promise<void> {
        if (!this.channel) return;
        for (const reg of this.consumers) {
            if (!reg.consumerTag) continue;
            try {
                await this.channel.cancel(reg.consumerTag);
                reg.consumerTag = undefined;
            } catch (err) {
                logger.warn({ err, queue: reg.queue }, 'RabbitMQService: consumer cancel error');
            }
        }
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

    /**
     * Closes the channel and connection. `purge` (default true) also clears the
     * search queue, which is what the consumer wants; a process that merely
     * shares the broker (the refresher) must pass `false` so it does not drop
     * searches queued for someone else.
     */
    async shutdown(opts: { purge?: boolean } = {}): Promise<void> {
        this.closing = true;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        try {
            if (this.channel) {
                await this.channel.close();
                if (opts.purge !== false) await this.channel.purgeQueue(config.RABBITMQ_SEARCH_QUEUE);
            }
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
        this.consumers.length = 0;
        this.reconnectListeners.clear();
        RabbitMQService.instance = null;
        logger.info('RabbitMQ disconnected');
    }
}
