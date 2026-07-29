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

/** Matches a canonical UUID (any version), case-insensitive. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Type guard: true when `raw` is a syntactically valid UUID search id.
 * Used by the paginated search endpoints, which require the client to supply a
 * stable searchId so per-source pagination cursors can be tracked across pages.
 */
export function isValidSearchId(raw: unknown): raw is string {
    return typeof raw === 'string' && UUID_RE.test(raw.trim());
}
