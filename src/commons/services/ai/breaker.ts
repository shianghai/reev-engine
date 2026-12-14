import logger from '../../utils/logger.js';
import { config } from '../../config.js';

/**
 * Process-local circuit breaker for the AI provider.
 *
 * An authentication / billing / permission rejection (401, 402, 403) is not
 * transient: every subsequent call from the same process with the same key
 * fails identically. Left unguarded, each item in a batch burns its full retry
 * budget against a provider that is never going to answer, and those seconds
 * accumulate inside the pipeline — long enough for a search endpoint's wait to
 * elapse and the request to return nothing, even though the raw results were
 * already in hand.
 *
 * Tripping the breaker turns those calls into instant no-ops, so enrichment
 * degrades to "no AI fields" in milliseconds instead of minutes. It re-arms
 * after a cooldown so a topped-up balance or rotated key recovers on its own.
 */

/**
 * Statuses that mean "this call can never succeed as configured".
 *
 * 401/402/403 — credentials, billing, permissions.
 * 404 — the endpoint or model does not exist. In practice this is a
 *   misconfigured base URL (the SDK appends `/v1/messages`, so a base URL
 *   ending in `/v1` yields `/v1/v1/messages`) or a stale model id. It repeats
 *   identically for every caller, and treating it as transient is what let a
 *   single bad URL burn every worker's entire time budget on doomed retries
 *   until the task was killed — losing results that had already been fetched.
 */
const FATAL_STATUSES = new Set([401, 402, 403, 404]);

let openUntil = 0;

/** True when an error will repeat for every caller until a human intervenes. */
export function isFatalAiError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;

    const status = (err as { status?: unknown }).status;
    if (typeof status === 'number' && FATAL_STATUSES.has(status)) return true;

    // SDK errors that lose their `status` on the way up still carry it as the
    // leading token of the message (e.g. `401 {"type":"error",…}`).
    const message = (err as { message?: unknown }).message;
    if (typeof message === 'string') {
        const leading = Number.parseInt(message, 10);
        if (FATAL_STATUSES.has(leading)) return true;
    }

    return false;
}

/** True while the breaker is open — callers should skip the provider entirely. */
export function aiBreakerOpen(): boolean {
    return Date.now() < openUntil;
}

/**
 * Opens the breaker for the configured cooldown if `err` is fatal.
 * Returns whether the error was fatal, so callers can also stop retrying.
 */
export function tripAiBreakerIfFatal(err: unknown): boolean {
    if (!isFatalAiError(err)) return false;

    const wasOpen = aiBreakerOpen();
    openUntil = Date.now() + config.AI_BREAKER_COOLDOWN_MS;

    if (!wasOpen) {
        logger.error(
            { err: (err as Error).message, cooldownMs: config.AI_BREAKER_COOLDOWN_MS },
            'AI provider returned a non-transient error — opening circuit breaker; '
            + 'enrichment is skipped until it re-arms. Check AI_API_KEY, AI_MODEL and '
            + 'AI_BASE_URL (it must NOT end in /v1 — the SDK appends that).',
        );
    }
    return true;
}

/** Test hook — closes the breaker immediately. */
export function resetAiBreaker(): void {
    openUntil = 0;
}
