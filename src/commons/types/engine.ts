/**
 * Engine-related types for search operations and events.
 */

import type { TrustTier } from './config.js';
import type { EntityStatus, Relationship } from './entity.js';

// ─── Search ──────────────────────────────────────────────────────────────────

export interface SearchResult {
    searchId: string;
    totalTasks: number;
}

export interface SearchStatus {
    pending: number;
    total: number;
    query: string;
}

// ─── Engine Events ───────────────────────────────────────────────────────────

export interface SearchStartedEvent {
    searchId: string;
    query: string;
    totalTasks: number;
}

export interface SearchResultEvent {
    searchId: string;
    endPointName: string;
    apiName: string;
    /** Plugin id the result came from (e.g. "golly") — the value callers pass in `sources`. */
    source: string;
    result: unknown;
}

export interface SearchErrorEvent {
    searchId: string;
    endPointName: string;
    apiName: string;
    error: Error | string;
}

export interface SearchCompleteEvent {
    searchId: string;
    query: string;
    totalTasks: number;
    errors: SearchErrorEvent[];
    /**
     * True when the engine stopped the search early (it reached its
     * `targetCount`), so the sources were NOT run to exhaustion.
     */
    truncated?: boolean;
}

export interface SearchDataEvent {
    searchId: string;
    apiName: string;
    endPointName: string;
    /** Plugin id the items came from (e.g. "golly") — the value callers pass in `sources`. */
    source: string;
    items: Record<string, unknown>[];
}

/**
 * Emitted whenever a worker successfully persists at least one item to the DB.
 * Useful for clients that want to short-circuit a fixed delay as soon as data
 * begins arriving.
 */
export interface SearchSavedEvent {
    searchId: string;
    apiName: string;
    endPointName: string;
    count: number;
}

export type EngineEventMap = {
    'search:started': [SearchStartedEvent];
    'search:result': [SearchResultEvent];
    'search:error': [SearchErrorEvent];
    'search:complete': [SearchCompleteEvent];
    'search:data': [SearchDataEvent];
    'search:saved': [SearchSavedEvent];
};

// ─── Database Items ──────────────────────────────────────────────────────────

export interface Entity {
    id: string;
    category: string;
    sourceName: string;
    sourceUrl: string;
    sourceEndpoint: string;
    searchPhrase: string;
    /** Legacy 0–10 column, DERIVED from `quality.overall`. Prefer `quality`. */
    trustScore: number;
    /** Provenance tier of the source, preserved verbatim. */
    trustTier: TrustTier | string;
    /** Multi-attribute quality breakdown (0–100 each). Absent on pre-migration documents. */
    quality?: import('../quality/types.js').QualityScores;
    /** Human review state, set when an operator saves a previewed result. */
    review?: import('../quality/types.js').ReviewInfo;
    /** Whether AI extraction produced this record's fields. */
    enriched?: boolean;
    /** When the data was retrieved from the source — drives the Timeliness attribute. */
    fetchedAt?: Date | string;
    itemInfo: Record<string, unknown>;

    // ── Entity / knowledge-graph fields ──
    /** Searchable display name (not a unique identifier). */
    name?: string;
    /** Finer classification within `category`, e.g. "Smartphone" under "product". */
    subcategory?: string;
    /** Classification confidence (0–1). Deterministic sources are 1. */
    confidence?: number;
    /** Review state derived from `confidence`. */
    status?: EntityStatus;
    /** Disambiguating name (e.g. "Apple iPhone 17 Pro Max"). Reserved — filled by enrichment. */
    canonicalName?: string | null;
    /** Every observed name for this entity. Reserved — filled by enrichment. */
    aliases?: string[];
    /** Graph edges to other entities. Reserved — filled by the relationships pipeline. */
    relationships?: Relationship[];

    /** `normaliseKey(canonicalName)` — what identity matching groups on. */
    canonicalKey?: string;
    /** 0–1 trust in `canonicalName`; gates promotion on a later sighting. */
    canonicalNameConfidence?: number;
    /** Resolved identity keys. Internal — projected out of client responses. */
    identityKeys?: string[];
    /** Bumped when a re-sighting matches this entity. `fetchedAt` is not touched. */
    lastSeenAt?: Date | string;
    /** Normalised `searchPhrase`, matched with exact equality by the read path. */
    searchPhraseKey?: string;

    // ── Core entity fields ──
    // The source-agnostic projection of `itemInfo`.
    description?: string;
    imageUrl?: string;
    url?: string;
}

export interface DbItemProps {
    category: string;
    sourceName: string;
    sourceUrl: string;
    sourceEndpoint: string;
    searchPhrase: string;
    trustScore: import('./config.js').TrustScoreConfig;
}

export interface PaginatedResponse<T> {
    items: T[];
    /**
     * Total matching documents. **Optional**: computing it is a second full pass
     * over the filter on every request, and an exact total over a collection the
     * consumer is still writing into is a fiction anyway. Omitted when the
     * caller asks for `hasMore` instead.
     */
    total?: number;
    page: number;
    pageSize: number;
    /** Omitted alongside `total`. */
    totalPages?: number;
    /** Whether another page exists — one extra row, not a second query. */
    hasMore?: boolean;
    /** Newest `fetchedAt` in the result set; drives the cache-first freshness check. */
    newestFetchedAt?: Date | undefined;
}

export interface ParsedApiResponse {
    results: Record<string, unknown>[];
    /**
     * The upstream items exactly as they arrived, before field transforms, the
     * custom transformer or AI enrichment — positionally aligned with `results`.
     *
     * Carried so the persist path can archive them (`searchresultitems`): a
     * better extractor shipped later can then be re-run over historical data
     * instead of re-querying every source and paying the API cost again.
     */
    rawResults?: Record<string, unknown>[];
    currentPage: number;
    totalPages: number;
}

// ─── Scroll ──────────────────────────────────────────────────────────────────

export interface ScrollResponse<T> {
    items: T[];
    nextCursor: string | null;
    hasMore: boolean;
}

// ─── Cache ───────────────────────────────────────────────────────────────────

export interface CachedPhrase {
    lastPageQueried: number;
    totalPages: number;
    lastQueryDate: number | Date;
}

export interface PhraseEndpointCache {
    endPointId: string;
    apiName: string;
    cachedPhrases: Map<string, CachedPhrase>;
}

/**
 * @deprecated Renamed to {@link Entity} when `reevitems` became `entities`.
 * Retained for one release so existing importers keep compiling.
 */
export type ReevItem = Entity;
