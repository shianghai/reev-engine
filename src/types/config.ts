/**
 * Core configuration types for the Reev Engine.
 */

// ─── Trust Score ─────────────────────────────────────────────────────────────

export type TrustTier =
    | 'paid_official'
    | 'paid_community'
    | 'ai_enriched'
    | 'free_structured'
    | 'free_unverified'
    | 'scraped'
    | 'unverified'
    | 'unknown';

export interface TrustScoreConfig {
    /** Base trust score for data from this API (0–10) */
    source: number;
    /** Trust score when AI enrichment overrides source data (0–10). Only for AI-enriched APIs. */
    aiEnriched?: number;
    /** Human-readable tier label */
    tier: TrustTier;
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
    apiKey: string;
    baseUrl: string;
    _idProps: string[];
    modulePath: string;
    trustScore: TrustScoreConfig;
    endPointNames: string[];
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
    modulePath: string;
    endPointName: string;
    apiKey: string;
    baseUrl: string;
    query: string;
    _idProps: string[];
    schemaMapper: SchemaMapperEntry[];
    trustScore: TrustScoreConfig;
    /** Plugin config for GenericApiWrapper (if loaded from plugin system) */
    pluginConfig?: import('../plugins/types.js').PluginManifest;
    /** Endpoint config for GenericApiWrapper */
    pluginEndpoint?: import('../plugins/types.js').PluginEndpoint;
    /** Whether to persist results to the database. Default: true */
    persist?: boolean;
    /** Whether to stream intermediate results back to the main thread. Default: false */
    stream?: boolean;
}

// ─── Environment ─────────────────────────────────────────────────────────────

export interface EnvConfig {
    MONGODB_URI: string;
    REDIS_URL: string;
    PORT: number;
    TMDB_API_KEY: string;
    GOOGLE_API_KEY: string;
    GOOGLE_CX_ID: string;
    AI_API_KEY?: string;
    AI_BASE_URL?: string;
    AI_MODEL?: string;
}
