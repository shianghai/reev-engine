/**
 * Engine-related types for search operations and events.
 */

import type { TrustTier } from './config.js';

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
    items: Record<string, unknown>[];
}

export type EngineEventMap = {
    'search:started': [SearchStartedEvent];
    'search:result': [SearchResultEvent];
    'search:error': [SearchErrorEvent];
    'search:complete': [SearchCompleteEvent];
    'search:data': [SearchDataEvent];
};

// ─── Database Items ──────────────────────────────────────────────────────────

export interface ReevItem {
    id: string;
    category: string;
    sourceName: string;
    sourceUrl: string;
    sourceEndpoint: string;
    searchPhrase: string;
    trustScore: number;
    trustTier: TrustTier | string;
    itemInfo: Record<string, unknown>;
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
