/**
 * API wrapper types and abstract base.
 */

import type { SchemaMapperEntry as _SchemaMapperEntry } from './config.js';
import type { ParsedApiResponse as _ParsedApiResponse } from './engine.js';

// ─── API Wrapper Interfaces ─────────────────────────────────────────────────

export interface ApiWrapper {
    makeRequest(url: string, method?: string, data?: unknown): Promise<ApiResponse>;
}

export interface ApiResponse {
    status: number;
    data: unknown;
    headers?: Record<string, string>;
}

// ─── TMDB-specific types ─────────────────────────────────────────────────────

export interface TmdbSearchResponse {
    page: number;
    total_pages: number;
    total_results: number;
    results: TmdbItem[];
}

export interface TmdbItem {
    poster_path: string | null;
    adult: boolean;
    overview: string;
    release_date: string;
    original_title: string;
    genre_ids: number[];
    id: number;
    media_type?: string;
    original_language: string;
    title: string;
    backdrop_path: string | null;
    popularity: number;
    vote_count: number;
    video: boolean;
    vote_average: number;
}

export interface TmdbGenre {
    id: number;
    name: string;
}

// ─── Google-specific types ───────────────────────────────────────────────────

export interface GoogleSearchApiResponse {
    kind: string;
    queries: {
        request: Array<{ totalResults: string; startIndex: number }>;
        nextPage?: Array<{ startIndex: number }>;
    };
    items?: Array<Record<string, unknown>>;
}

// ─── Endpoint Handler types ──────────────────────────────────────────────────

export type ResponseListener = (response: unknown) => void | Promise<void>;
export type DoneListener = () => void;
export type SavedListener = (nextPage: number, totalPages: number) => void;
