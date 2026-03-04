import logger from './logger.js';

/**
 * Token-bucket rate limiter.
 *
 * Allows a configurable burst of requests (`maxTokens`) and refills
 * at a steady `refillRate` tokens per second.  Callers that exceed
 * the bucket are enqueued and resolved in FIFO order once tokens
 * become available.
 *
 * Uses a lightweight 100 ms polling interval (only active while
 * waiters exist) — no per-waiter timers.
 */
export class TokenBucket {
    private tokens: number;
    private readonly maxTokens: number;
    private readonly refillRate: number; // tokens per second
    private lastRefill: number;
    private readonly waitQueue: Array<() => void> = [];
    private refillTimer: ReturnType<typeof setInterval> | null = null;

    constructor(maxTokens: number, refillRate: number) {
        this.maxTokens = Math.max(1, maxTokens);
        this.tokens = this.maxTokens;
        this.refillRate = Math.max(0.1, refillRate);
        this.lastRefill = Date.now();
    }

    // ─── Public ──────────────────────────────────────────────────────────

    /**
     * Acquire one token.  Resolves immediately if a token is available,
     * otherwise waits until one is refilled.
     */
    async acquire(): Promise<void> {
        this.refill();

        if (this.tokens >= 1) {
            this.tokens -= 1;
            return;
        }

        return new Promise<void>((resolve) => {
            this.waitQueue.push(resolve);
            this.startDrainLoop();
            logger.debug(
                { queueLength: this.waitQueue.length },
                'TokenBucket: request queued waiting for token',
            );
        });
    }

    /** Current number of available tokens (floored to an integer). */
    get available(): number {
        this.refill();
        return Math.floor(this.tokens);
    }

    /** Number of callers waiting for a token. */
    get pending(): number {
        return this.waitQueue.length;
    }

    /** Stop the refill timer and reject all pending waiters. */
    destroy(): void {
        if (this.refillTimer) {
            clearInterval(this.refillTimer);
            this.refillTimer = null;
        }
        // Drain remaining waiters so they are not leaked
        while (this.waitQueue.length > 0) {
            const next = this.waitQueue.shift();
            next?.();
        }
    }

    // ─── Private ─────────────────────────────────────────────────────────

    private refill(): void {
        const now = Date.now();
        const elapsedSec = (now - this.lastRefill) / 1_000;
        const added = elapsedSec * this.refillRate;
        this.tokens = Math.min(this.maxTokens, this.tokens + added);
        this.lastRefill = now;
    }

    /**
     * Start a 100 ms polling loop that refills tokens and drains the
     * wait queue.  The loop auto-stops when no waiters remain.
     */
    private startDrainLoop(): void {
        if (this.refillTimer) return;

        this.refillTimer = setInterval(() => {
            this.refill();

            while (this.tokens >= 1 && this.waitQueue.length > 0) {
                this.tokens -= 1;
                const next = this.waitQueue.shift();
                next?.();
            }

            if (this.waitQueue.length === 0 && this.refillTimer) {
                clearInterval(this.refillTimer);
                this.refillTimer = null;
            }
        }, 100);

        // Allow Node to exit even if the timer is still running
        if (this.refillTimer && typeof this.refillTimer === 'object' && 'unref' in this.refillTimer) {
            this.refillTimer.unref();
        }
    }
}
