import { MAX_QUERY_LENGTH } from '../constants.js';

/**
 * Input sanitization helpers.
 *
 * Applied at the API boundary (controllers) before any
 * business logic touches the raw user input.
 */

/**
 * Sanitise a raw search query:
 * - Trims leading / trailing whitespace
 * - Strips ASCII control characters (0x00-0x1F except 0x20)
 * - Collapses consecutive whitespace to a single space
 * - Truncates to `MAX_QUERY_LENGTH` characters
 *
 * Returns `null` if the result is empty.
 */
export function sanitizeSearchQuery(raw: string | undefined | null): string | null {
    if (!raw) return null;

    const cleaned = raw
        // eslint-disable-next-line no-control-regex
        .replace(/[\x00-\x1F]+/g, ' ')   // strip control chars
        .replace(/\s{2,}/g, ' ')          // collapse whitespace
        .trim()
        .slice(0, MAX_QUERY_LENGTH);

    return cleaned.length > 0 ? cleaned : null;
}
