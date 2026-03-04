import logger from './logger.js';

/**
 * Retries a function with exponential backoff and jitter.
 *
 * @param fn - The async function to retry.
 * @param retries - Maximum number of retries (default 5).
 * @param baseDelay - Initial delay in ms (default 1000).
 * @returns The resolved value of fn.
 */
export async function retryWithBackoff<T>(
    fn: () => Promise<T>,
    retries = 5,
    baseDelay = 1000,
): Promise<T> {
    try {
        return await fn();
    } catch (error) {
        if (retries === 0) throw error;

        // Exponential backoff with jitter: delay * 2 + random(0, delay)
        const jitter = Math.random() * baseDelay;
        const nextDelay = baseDelay * 2 + jitter;

        logger.warn({ retriesLeft: retries, nextDelay: Math.round(nextDelay) }, 'Retrying after backoff');

        await new Promise<void>((resolve) => setTimeout(resolve, nextDelay));
        return retryWithBackoff(fn, retries - 1, nextDelay);
    }
}
