import { describe, it, expect, beforeEach } from 'vitest';
import { isFatalAiError, aiBreakerOpen, tripAiBreakerIfFatal, resetAiBreaker } from '../breaker.js';

/** An error shaped like one the Anthropic SDK throws. */
function sdkError(status: number, body: string): Error & { status: number } {
    return Object.assign(new Error(`${status} ${body}`), { status });
}

describe('AI circuit breaker', () => {
    beforeEach(() => resetAiBreaker());

    it('treats invalid credentials as fatal', () => {
        expect(isFatalAiError(sdkError(401, '{"type":"authentication_error"}'))).toBe(true);
    });

    it('treats an exhausted balance as fatal', () => {
        expect(isFatalAiError(sdkError(402, '{"message":"Insufficient Balance"}'))).toBe(true);
    });

    it('recognises a fatal status carried only in the message', () => {
        expect(isFatalAiError(new Error('403 {"type":"permission_error"}'))).toBe(true);
    });

    it('leaves transient failures retryable', () => {
        expect(isFatalAiError(sdkError(429, 'rate limited'))).toBe(false);
        expect(isFatalAiError(sdkError(500, 'server error'))).toBe(false);
        expect(isFatalAiError(new Error('socket hang up'))).toBe(false);
        expect(isFatalAiError(undefined)).toBe(false);
    });

    it('opens on a fatal error and short-circuits later calls', () => {
        expect(aiBreakerOpen()).toBe(false);
        expect(tripAiBreakerIfFatal(sdkError(402, 'Insufficient Balance'))).toBe(true);
        expect(aiBreakerOpen()).toBe(true);
    });

    it('stays closed for retryable errors', () => {
        expect(tripAiBreakerIfFatal(sdkError(429, 'rate limited'))).toBe(false);
        expect(aiBreakerOpen()).toBe(false);
    });
});
