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

export interface ReevItem {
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
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
}

export interface ParsedApiResponse {
    results: Record<string, unknown>[];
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
