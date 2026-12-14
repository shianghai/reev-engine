/**
 * Entity identity keys — what "the same thing" means concretely.
 *
 * `constructId` (mongo_utils) hashes a source's declared `idProps`, so the same
 * page returned under a changed `<title>` produces a different `id` and lands as
 * a second document. Identity keys are the source-independent answer: a
 * namespaced, normalised set per item, any one of which is enough to recognise a
 * re-sighting.
 *
 * Keys are graded. A *strong* key (a canonical URL, a source's own external id,
 * an ISBN) identifies the entity on its own. The *weak* key — canonical name
 * plus category — never matches across categories, because "Mercury" the planet
 * and "Mercury" the element must not collapse into one record.
 */

import { normaliseKey } from '../quality/consensus.js';

/** Query/tracking parameters that never change which page is being referenced. */
const TRACKING_PARAMS = [
    /^utm_/i, /^gclid$/i, /^fbclid$/i, /^msclkid$/i, /^dclid$/i, /^igshid$/i,
    /^mc_/i, /^ref$/i, /^ref_$/i, /^referrer$/i, /^source$/i, /^campaign$/i,
    /^tag$/i, /^_ga$/i, /^_gl$/i, /^yclid$/i, /^spm$/i, /^scm$/i,
];

/** `itemInfo` fields that carry a globally unique published identifier. */
const STRONG_ID_FIELDS: Array<{ field: string; ns: string }> = [
    { field: 'isbn', ns: 'isbn' },
    { field: 'isbn13', ns: 'isbn' },
    { field: 'ean', ns: 'ean' },
    { field: 'gtin', ns: 'gtin' },
    { field: 'upc', ns: 'gtin' },
    { field: 'doi', ns: 'doi' },
    { field: 'imdb_id', ns: 'imdb' },
    { field: 'imdbId', ns: 'imdb' },
];

/** Fields a source uses for its own primary key, in precedence order. */
const EXTERNAL_ID_FIELDS = ['external_id', 'externalId', 'id'];

/** Fields that may carry the entity's canonical URL, in precedence order. */
const URL_FIELDS = ['url', 'link', 'product_url', 'productUrl', 'display_url', 'permalink'];

export interface IdentityInput {
    itemInfo?: Record<string, unknown> | undefined;
    /** The entity's promoted `url` column, preferred over anything in `itemInfo`. */
    url?: string | undefined;
    category?: string | undefined;
    canonicalKey?: string | undefined;
    sourceName?: string | undefined;
}

/** Prefix marking the weak, category-scoped key. */
export const WEAK_KEY_PREFIX = 'canon:';

/**
 * Categories that carry no discriminating information.
 *
 * The weak key is only safe because it is scoped to a category — "Mercury" the
 * planet cannot collapse into "Mercury" the element. That guarantee evaporates
 * when the category itself means "we don't know": `canon:unknown:x` matching
 * `canon:unknown:y` is name-only matching under a different name, and it will
 * happily merge an Apple store page with a Wikipedia article because both are
 * titled "iPhone 16".
 *
 * Such items get strong keys (their URL) and nothing else; a real merge still
 * happens once something classifies them.
 */
const NON_DISCRIMINATING_CATEGORIES = new Set(['unknown', 'inferenced', '']);

/** True for the one key grade that may not match on its own across categories. */
export function isWeakKey(key: string): boolean {
    return key.startsWith(WEAK_KEY_PREFIX);
}

/**
 * Canonicalises a URL for identity comparison: lowercase host, no scheme, no
 * `www.`, no tracking parameters, no trailing slash, no fragment. Remaining
 * query parameters are sorted so parameter order stops mattering.
 *
 * Returns `undefined` for anything that will not parse as a URL — a bad URL must
 * never become a key that two unrelated items could share.
 */
export function canonicalizeUrl(raw: unknown): string | undefined {
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    if (!trimmed) return undefined;

    // Any scheme at all disqualifies the string unless it is http(s). Testing
    // only for `://` would let `mailto:a@b.com` through: prefixing it with
    // `https://` parses to host `b.com` with `mailto:a` as userinfo, minting a
    // key that every address at that domain would share.
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(trimmed)?.[1]?.toLowerCase();
    if (scheme && scheme !== 'http' && scheme !== 'https') return undefined;

    let parsed: URL;
    try {
        parsed = new URL(scheme ? trimmed : `https://${trimmed}`);
    } catch {
        return undefined;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;

    const host = parsed.host.toLowerCase().replace(/^www\./, '');
    if (!host) return undefined;

    const params = [...parsed.searchParams.entries()]
        .filter(([k]) => !TRACKING_PARAMS.some((re) => re.test(k)))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

    const path = parsed.pathname.replace(/\/+$/, '');
    const query = params.length > 0
        ? '?' + params.map(([k, v]) => `${k}=${v}`).join('&')
        : '';

    return `${host}${path}${query}`;
}

function firstString(source: Record<string, unknown>, fields: string[]): string | undefined {
    for (const field of fields) {
        const value = source[field];
        if (typeof value === 'string' && value.trim()) return value.trim();
        if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    }
    return undefined;
}

/**
 * Resolves the full identity-key set for one item, strongest first.
 *
 * The result is deduplicated and stored on the entity as `identityKeys`, backed
 * by a NON-unique multikey index: a unique one would reject any document sharing
 * a single element with an existing one, which is stricter than
 * {@link identityMatches} and fails outright on empty arrays.
 */
export function resolveIdentityKeys(input: IdentityInput): string[] {
    const itemInfo = input.itemInfo ?? {};
    const keys: string[] = [];

    // ── strong: canonical URL ──
    const url = canonicalizeUrl(input.url) ?? canonicalizeUrl(firstString(itemInfo, URL_FIELDS));
    if (url) keys.push(`url:${url}`);

    // ── strong: the source's own primary key ──
    if (input.sourceName) {
        const externalId = firstString(itemInfo, EXTERNAL_ID_FIELDS);
        if (externalId) {
            keys.push(`ext:${normaliseKey(input.sourceName)}:${externalId.toLowerCase()}`);
        }
    }

    // ── strong: published global identifiers ──
    for (const { field, ns } of STRONG_ID_FIELDS) {
        const value = itemInfo[field];
        if (typeof value === 'string' && value.trim()) {
            const cleaned = value.replace(/[\s-]/g, '').toLowerCase();
            if (cleaned) keys.push(`${ns}:${cleaned}`);
        }
    }

    // ── weak: canonical name within a category ──
    if (input.canonicalKey && input.category) {
        const category = normaliseKey(input.category);
        const canon = normaliseKey(input.canonicalKey);
        if (canon && category && !NON_DISCRIMINATING_CATEGORIES.has(category)) {
            keys.push(`${WEAK_KEY_PREFIX}${category}:${canon}`);
        }
    }

    return [...new Set(keys)];
}

/**
 * True when two key sets identify the same entity.
 *
 * Sharing any strong key is enough. The weak key matches only alongside an equal
 * category — and since the category is baked into the weak key itself, that
 * comparison is just string equality.
 */
export function identityMatches(a: readonly string[], b: readonly string[]): boolean {
    if (a.length === 0 || b.length === 0) return false;
    const other = new Set(b);
    return a.some((key) => other.has(key));
}

/** The strong subset — the keys that may match on their own. */
export function strongKeys(keys: readonly string[]): string[] {
    return keys.filter((k) => !isWeakKey(k));
}
