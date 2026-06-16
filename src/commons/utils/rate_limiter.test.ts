import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TokenBucket } from './rate_limiter.js';

// Suppress pino logger output during tests
vi.mock('./logger.js', () => ({
    default: {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
    },
}));

describe('TokenBucket', () => {
    let bucket: TokenBucket;

    afterEach(() => {
        bucket?.destroy();
    });

    it('allows immediate acquire when tokens are available', async () => {
        bucket = new TokenBucket(5, 1);
        expect(bucket.available).toBe(5);
        await bucket.acquire();
        expect(bucket.available).toBe(4);
    });

    it('drains all tokens from the burst capacity', async () => {
        bucket = new TokenBucket(3, 1);
        await bucket.acquire();
        await bucket.acquire();
        await bucket.acquire();
        expect(bucket.available).toBe(0);
    });

    it('queues callers when tokens are exhausted', async () => {
        bucket = new TokenBucket(1, 100); // high refill for fast test
        await bucket.acquire(); // drain the bucket

        const start = Date.now();
        await bucket.acquire(); // should wait for refill
        const elapsed = Date.now() - start;

        // Refill timer polls every 100ms, with 100 tokens/s → ~10ms for 1 token
        expect(elapsed).toBeLessThan(500);
    });

    it('refills tokens over time', async () => {
        bucket = new TokenBucket(5, 50); // 50 tokens/sec
        // Drain all tokens
        for (let i = 0; i < 5; i++) await bucket.acquire();
        expect(bucket.available).toBe(0);

        // Wait for refill
        await new Promise((r) => setTimeout(r, 150));
        expect(bucket.available).toBeGreaterThan(0);
    });

    it('clamps maxTokens to at least 1', () => {
        bucket = new TokenBucket(0, 1);
        expect(bucket.available).toBe(1);
    });

    it('clamps refillRate to at least 0.1', async () => {
        bucket = new TokenBucket(1, 0);
        // Should not throw — refillRate is floored to 0.1
        await bucket.acquire();
    });

    it('resolves pending waiters on destroy', async () => {
        bucket = new TokenBucket(1, 0.1); // slow refill
        await bucket.acquire(); // drain

        // Start a waiter — it should resolve when destroy is called
        const promise = bucket.acquire();
        expect(bucket.pending).toBe(1);

        bucket.destroy();
        await promise; // should resolve (not hang)
        expect(bucket.pending).toBe(0);
    });

    it('handles concurrent acquires fairly (FIFO)', async () => {
        bucket = new TokenBucket(1, 100); // fast refill
        await bucket.acquire(); // drain

        const order: number[] = [];
        const p1 = bucket.acquire().then(() => order.push(1));
        const p2 = bucket.acquire().then(() => order.push(2));
        const p3 = bucket.acquire().then(() => order.push(3));

        await Promise.all([p1, p2, p3]);
        expect(order).toEqual([1, 2, 3]);
    });
});
