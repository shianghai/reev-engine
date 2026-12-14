/**
 * Deterministic entity-name normalisation.
 *
 * Search results carry display text, not identity: Google returns
 * `"Buy iPhone 17 Pro Max 512GB | Free Delivery — ShopName"` where the entity is
 * `"iPhone 17 Pro Max"`. This module turns the former into the latter using
 * table-driven string rules only — no AI, no I/O, microseconds per call — so it
 * runs on every item of every page, including the live/direct path.
 *
 * It is deliberately conservative. Every rule that fires is one that could in
 * principle damage a real name (a band called "Buy Nothing", a product whose
 * name contains a hyphen), so the result is rejected outright when it loses too
 * much of the input, and the caller always keeps the original as an alias.
 * Nothing is lost — only deprioritised.
 */

/** Segment separators. Spaced hyphen only: never inside a hyphenated word. */
const SEPARATOR_RE = /\s*(?:\||–|—|·|»|::)\s*|\s+-\s+/g;

/** True when a string still carries a separator after normalisation. */
const HAS_SEPARATOR_RE = /(?:\||–|—|·|»|::)|\s-\s/;

/**
 * Trailing segments that name the publisher rather than the entity. Compared
 * against a whole segment, case-insensitively.
 */
const SITE_SUFFIXES = [
    'wikipedia', 'the free encyclopedia', 'youtube', 'imdb', 'rotten tomatoes',
    'metacritic', 'amazon', 'amazon.com', 'ebay', 'etsy', 'walmart', 'target',
    'best buy', 'aliexpress', 'alibaba', 'reddit', 'quora', 'pinterest',
    'facebook', 'instagram', 'twitter', 'tiktok', 'linkedin', 'spotify',
    'apple music', 'google play', 'app store', 'steam', 'goodreads', 'letterboxd',
    'official site', 'official website', 'home', 'homepage', 'buy online',
    'free shipping', 'free delivery', 'shop now', 'online shopping', 'reviews',
    'wiki', 'fandom', 'britannica', 'stack overflow', 'github', 'npm',
];

/** Leading marketing copy. Anchored, case-insensitive, applied repeatedly. */
const LEADING_NOISE_RE = /^(?:buy|shop|best|cheap|official|sale|discount|top\s+\d+)\s+/i;

/**
 * Bracketed noise. Year parentheticals like `(2024)` are deliberately absent —
 * they disambiguate films and are part of how people search.
 */
const BRACKET_NOISE_RE =
    /\s*[[(](?:official\s+(?:music\s+)?video|official\s+audio|official\s+trailer|official|hd|4k|8k|uhd|full\s+hd|remastered|lyrics|lyric\s+video|audio|review|trailer|teaser|explicit|clean)[\])]\s*/gi;

/** Zero-width and control characters that survive NFKC. */
// eslint-disable-next-line no-control-regex
const INVISIBLE_RE = new RegExp('[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028\u2029\uFEFF]', 'g');

/**
 * Words that are never an entity on their own. Stripping segments can leave one
 * standing ("Buy | Wikipedia, the free encyclopedia …" reduces to "Buy"), and
 * returning that as a confident canonical name would be worse than returning
 * the raw headline.
 */
const DEGENERATE_RE = /^(?:buy|shop|best|cheap|official|sale|discount|new|home|homepage|reviews?|news|top|more|here|click|shop\s+now|read\s+more)$/i;

/** Punctuation and connectors left dangling once a segment is removed. */
const DANGLING_RE = /^[\s\-–—|·:,.;/\\&+]+|[\s\-–—|·:,.;/\\&+]+$/g;
const TRAILING_CONNECTOR_RE = /\s+(?:by|for|from|with|and|the|a|an|in|on|at|of|to)$/i;

/** Below this share of the original length, the rules are assumed to have overreached. */
const MIN_RETAINED_RATIO = 0.3;

/** A name at or under this many tokens reads as an entity rather than a headline. */
const CLEAN_TOKEN_LIMIT = 6;
/** Above this, the result is still headline-shaped and worth an AI opinion. */
const NOISY_TOKEN_LIMIT = 8;

export interface NormalizeNameOptions {
    /**
     * The item's own host or `displayLink`. A trailing segment equal to it names
     * the site, not the entity — Google's `displayLink` makes this exact.
     */
    host?: string | undefined;
}

export interface NormalizedName {
    /** The cleaned name. Falls back to the trimmed input when the rules overreach. */
    canonicalName: string;
    /** 0–1. Drives `needsAi` and the `needs_review` downgrade. */
    confidence: number;
    /** True when the deterministic pass is not trusted to be enough on its own. */
    needsAi: boolean;
    /** True when any rule changed the input. */
    ruleFired: boolean;
}

/** Strips scheme, `www.` and path so a segment can be compared against a host. */
function bareHost(value: string): string {
    return value
        .trim()
        .toLowerCase()
        .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
        .replace(/^www\./, '')
        .split('/')[0]!
        .split('?')[0]!
        .trim();
}

/** True when a segment names the publisher rather than the entity. */
function isSiteSegment(segment: string, host?: string): boolean {
    const s = segment.trim().toLowerCase().replace(/[.\s]+$/, '');
    if (!s) return true;

    // Exact match, or a stop-list entry plus a gloss
    // ("Wikipedia, the free encyclopedia").
    if (SITE_SUFFIXES.some((sfx) => s === sfx || s.startsWith(sfx + ' ') || s.startsWith(sfx + ','))) {
        return true;
    }

    if (host) {
        const h = bareHost(host);
        if (h) {
            // Match the host and its registrable label, so a segment "ShopName"
            // is recognised against the host "shopname.com".
            const label = h.split('.')[0] ?? '';
            const collapsed = s.replace(/\s+/g, '');
            if (collapsed === h || collapsed === h.replace(/\./g, '') || (label.length > 2 && collapsed === label)) {
                return true;
            }
        }
    }

    return false;
}

function tokenCount(value: string): number {
    return value.split(/\s+/).filter(Boolean).length;
}

/** True when the result names no entity at all — pure marketing, or a bare site name. */
function isDegenerate(value: string): boolean {
    const s = value.trim().toLowerCase().replace(/[.\s]+$/, '');
    return DEGENERATE_RE.test(s) || SITE_SUFFIXES.includes(s);
}

function isAllUpper(value: string): boolean {
    return /[A-Z]/.test(value) && value === value.toUpperCase();
}

/**
 * Title-cases a shouted name, leaving alphanumeric tokens alone: `WH-1000XM5`
 * is a model number, and "Wh-1000Xm5" is not an improvement on it.
 */
function titleCase(value: string): string {
    return value.replace(/[\p{L}\p{N}'’-]+/gu, (word) => {
        if (/\d/.test(word)) return word;
        return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    });
}

/**
 * Normalises a raw display name into the shortest complete proper name a person
 * would search for. Returns `null` only when the input carries no usable text.
 */
export function normalizeName(raw: unknown, opts: NormalizeNameOptions = {}): NormalizedName | null {
    if (typeof raw !== 'string') return null;

    // 1. Unicode NFKC, strip invisibles, collapse whitespace.
    const original = raw.normalize('NFKC').replace(INVISIBLE_RE, ' ').replace(/\s+/g, ' ').trim();
    if (!original) return null;

    let working = original;
    let ruleFired = false;

    // 2. Split on separators and drop trailing publisher segments.
    const segments = working.split(SEPARATOR_RE).map((s) => s.trim()).filter(Boolean);
    if (segments.length > 1) {
        let end = segments.length;
        // Never strip back past the first segment — that is the entity.
        while (end > 1 && isSiteSegment(segments[end - 1]!, opts.host)) end--;
        if (end < segments.length) {
            working = segments.slice(0, end).join(' - ');
            ruleFired = true;
        }
    }

    // Baseline for the overreach guard below. Dropping a segment that matched
    // the stop-list or the item's own host is a high-confidence removal, and it
    // is routinely most of the string ("The Matrix - Wikipedia, the free
    // encyclopedia"). Measuring the guard against the original would veto
    // exactly the cases this function exists for, so the guard covers only the
    // fuzzier prefix/bracket/trim rules that follow.
    const baseline = working;

    // 3. Strip leading marketing prefixes, repeatedly ("Buy Cheap iPhone").
    for (let i = 0; i < 3; i++) {
        const stripped = working.replace(LEADING_NOISE_RE, '');
        if (stripped === working) break;
        working = stripped;
        ruleFired = true;
    }

    // 4. Strip bracketed noise (year parentheticals survive).
    const debracketed = working.replace(BRACKET_NOISE_RE, ' ').replace(/\s+/g, ' ').trim();
    if (debracketed !== working) {
        working = debracketed;
        ruleFired = true;
    }

    // 5. Trim dangling punctuation and trailing connector words.
    const trimmed = working.replace(DANGLING_RE, '').replace(TRAILING_CONNECTOR_RE, '').trim();
    if (trimmed !== working) {
        working = trimmed;
        ruleFired = true;
    }

    // 6. Title-case shouted names.
    if (isAllUpper(working) && tokenCount(working) > 1) {
        working = titleCase(working);
        ruleFired = true;
    }

    // 7. Reject an overreaching result and fall back.
    if (working.length < 2 || working.length < baseline.length * MIN_RETAINED_RATIO) {
        working = baseline;
        ruleFired = baseline !== original;
    }

    // 8. A result that is itself pure marketing or a bare site name is not a
    // name. Hand back the raw string and let the AI fallback have a go —
    // claiming "Buy" at 0.9 confidence would be worse than admitting defeat.
    let degenerate = false;
    if (isDegenerate(working)) {
        working = original;
        ruleFired = false;
        degenerate = true;
    }

    const tokens = tokenCount(working);
    const hasSeparator = HAS_SEPARATOR_RE.test(working);
    const stillNoisy = tokens > NOISY_TOKEN_LIMIT || hasSeparator;

    let confidence: number;
    let needsAi: boolean;
    if (degenerate) {
        confidence = 0.5;
        needsAi = true;
    } else if (!ruleFired && tokens <= CLEAN_TOKEN_LIMIT && !hasSeparator) {
        // Already clean on arrival — most TMDB and golly titles land here.
        confidence = 1;
        needsAi = false;
    } else if (ruleFired && !stillNoisy && tokens <= CLEAN_TOKEN_LIMIT) {
        confidence = 0.9;
        needsAi = false;
    } else {
        confidence = 0.5;
        needsAi = true;
    }

    return { canonicalName: working, confidence, needsAi, ruleFired };
}
