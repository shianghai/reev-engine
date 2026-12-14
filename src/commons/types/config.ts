/**
 * Core configuration types for the Reev Engine.
 */

import { PluginEndpoint } from '../plugins/index.js';

// ─── Trust Score ─────────────────────────────────────────────────────────────

export type TrustTier =
    | 'paid_official'
    | 'paid_structured'
    | 'paid_community'
    | 'ai_enriched'
    | 'free_structured'
    | 'free_unverified'
    | 'scraped'
    | 'unverified'
    | 'unknown';

/**
 * Per-source quality declaration from a plugin manifest.
 *
 * Only `source` and `tier` are required; everything else is derived from the
 * tier (see `quality/tier_defaults.ts`), so existing manifests keep working
 * unchanged. The optional fields feed the multi-attribute quality model.
 */
export interface TrustScoreConfig {
    /** Base trust score for data from this API (0–10) */
    source: number;
    /** Trust score when AI enrichment overrides source data (0–10). Only for AI-enriched APIs. */
    aiEnriched?: number;
    /** Human-readable tier label */
    tier: TrustTier;
    /** Historical correctness / uptime of this source (0–100). Defaults from `tier`. */
    reliability?: number;
    /** Weight of this source's vote when sources disagree (0–100). Defaults from `tier`. */
    authority?: number;
    /** Whether this is an independent organisation (guards correlated errors). Defaults from `tier`. */
    independent?: boolean;
    /** How often this source's data is expected to change; drives the Timeliness decay. */
    refreshIntervalHours?: number;
}

// ─── Schema Mapper ───────────────────────────────────────────────────────────

/**
 * A single mapping entry: `{ schemaField: apiResponseField }`.
 * The value can be a string (direct mapping) or a string array (nested path).
 */
export type SchemaMapperEntry = Record<string, string | string[]>;

// ─── API Configuration ──────────────────────────────────────────────────────

export interface ApiConfig {
    name: string;
    baseUrl: string;
    _idProps: string[];
    trustScore: TrustScoreConfig;
    endpoints: PluginEndpoint[];
    schemaMapper: SchemaMapperEntry[];
}

export interface ApiCategory {
    name: string;
    apiList: ApiConfig[];
}

export type ApiCategories = ApiCategory[];

// ─── Worker Task ─────────────────────────────────────────────────────────────

export interface WorkerTask {
    searchId: string;
    categoryName: string;
    apiName: string;
    endPointName: string;
    baseUrl: string;
    query: string;
    _idProps: string[];
    schemaMapper: SchemaMapperEntry[];
    trustScore: TrustScoreConfig;
    /** Plugin manifest used to instantiate GenericApiWrapper. */
    pluginConfig: import('../plugins/types.js').PluginManifest;
    /** Endpoint config used to instantiate GenericApiWrapper. */
    pluginEndpoint: import('../plugins/types.js').PluginEndpoint;
    /** Whether to persist results to the database. Default: true */
    persist?: boolean;
    /** Whether to stream intermediate results back to the main thread. Default: false */
    stream?: boolean;
    /**
     * When true, the worker runs in searchId-scoped paginated mode: it fetches
     * only `pageSize` items (its portion) starting from the cursor cached for
     * this (searchId, endpoint), posts them once, and stores the advanced cursor.
     */
    paginate?: boolean;
    /** This endpoint's portion of the requested page size. Paginated mode only. */
    pageSize?: number;
    /** 1-based client page number. The worker serves this endpoint's slice for that page. */
    page?: number;
    /** True on the first request of a session — the worker resets its cursor to page 1. */
    fresh?: boolean;
    /**
     * Cap on upstream pages this endpoint may fetch for the run. Set from the
     * request's `depth`: an interactive search takes 1, a background crawl none.
     */
    maxPages?: number;
    /** Refresh run: persisted re-sightings overwrite stored data (reviewed entities excepted). */
    refresh?: boolean;
}

// ─── Environment ─────────────────────────────────────────────────────────────

export interface EnvConfig {
    MONGODB_URI: string;
    REDIS_URL: string;
    PORT: number;
    AI_API_KEY?: string;
    AI_BASE_URL?: string;
    AI_MODEL?: string;
}
