import { describe, it, expect, vi } from 'vitest';
import { retryWithBackoff } from './axios_utils.js';

// Suppress logger output during tests
vi.mock('./logger.js', () => ({
    default: {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
    },
}));

describe('retryWithBackoff', () => {
    it('returns result on first success', async () => {
        const fn = vi.fn().mockResolvedValue('ok');
        const result = await retryWithBackoff(fn, 3, 10);
        expect(result).toBe('ok');
        expect(fn).toHaveBeenCalledTimes(1);
    });

    it('retries on failure and succeeds on nth attempt', async () => {
        const fn = vi.fn()
            .mockRejectedValueOnce(new Error('fail 1'))
            .mockRejectedValueOnce(new Error('fail 2'))
            .mockResolvedValue('ok');

        const result = await retryWithBackoff(fn, 3, 10);
        expect(result).toBe('ok');
        expect(fn).toHaveBeenCalledTimes(3);
    });

    it('throws after exhausting all retries', async () => {
        const fn = vi.fn().mockRejectedValue(new Error('permanent failure'));

        await expect(retryWithBackoff(fn, 2, 10)).rejects.toThrow('permanent failure');
        // initial call + 2 retries = 3 total
        expect(fn).toHaveBeenCalledTimes(3);
    });

    it('applies exponential backoff with jitter', async () => {
        const delays: number[] = [];
        const origSetTimeout = globalThis.setTimeout;

        vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms: number) => {
            delays.push(ms);
            return origSetTimeout(fn, 0); // resolve immediately for test speed
        }) as typeof setTimeout);

        const fnMock = vi.fn()
            .mockRejectedValueOnce(new Error('fail'))
            .mockResolvedValue('done');

        await retryWithBackoff(fnMock, 1, 100);

        // First delay should be >= 200 (baseDelay * 2 + jitter ∈ [0, baseDelay])
        expect(delays.length).toBe(1);
        expect(delays[0]).toBeGreaterThanOrEqual(200);
        expect(delays[0]).toBeLessThanOrEqual(300);

        vi.restoreAllMocks();
    });
});
