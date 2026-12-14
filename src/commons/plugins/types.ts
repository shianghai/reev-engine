/**
 * TypeScript interfaces for YAML-based plugin manifests.
 */

import type { TrustTier } from '../types/config.js';

// ─── Auth ────────────────────────────────────────────────────────────────────

export type PluginAuthType = 'query_param' | 'bearer' | 'header' | 'basic' | 'oauth2' | 'none';

export interface PluginOAuth2Config {
    grantType: 'client_credentials' | 'authorization_code';
    tokenUrl: string;
    clientIdEnvVar: string;
    clientSecretEnvVar: string;
    scopes?: string[];
    /** Required for authorization_code grant */
    authorizationUrl?: string;
    /** Required for authorization_code grant */
    redirectUri?: string;
    /** Required for authorization_code grant — env var holding the persisted refresh token */
    refreshTokenEnvVar?: string;
}

export interface PluginBasicAuthConfig {
    usernameEnvVar: string;
    passwordEnvVar: string;
}

export interface PluginAuth {
    type: PluginAuthType;
    /** For query_param / bearer / header */
    paramName?: string;
    /** For query_param / bearer / header — env var holding the key */
    envVar?: string;
    /** For oauth2 */
    oauth2?: PluginOAuth2Config;
    /** For basic */
    basic?: PluginBasicAuthConfig;
}

// ─── Trust Score ─────────────────────────────────────────────────────────────

/**
 * Manifest-declared source quality. `source`/`tier` are required; the rest is
 * derived from the tier (see `quality/tier_defaults.ts`) when omitted, so no
 * existing manifest has to change.
 */
export interface PluginTrustScore {
    source: number;
    tier: TrustTier | string;
    aiEnriched?: number;
    /** Historical correctness / uptime of this source (0–100). */
    reliability?: number;
    /** Weight of this source's vote when sources disagree (0–100). */
    authority?: number;
    /** Whether this counts as an independent organisation for consensus purposes. */
    independent?: boolean;
    /** Expected refresh window in hours; drives the Timeliness decay. */
    refreshIntervalHours?: number;
}

// ─── Lookups ─────────────────────────────────────────────────────────────────

export interface PluginLookup {
    path: string;
    params?: Record<string, string>;
    responsePath: string | string[];
    keyField: string;
    valueField: string;
}

// ─── Pagination ──────────────────────────────────────────────────────────────

export type PaginationType = 'page' | 'offset' | 'cursor';

export interface PluginPagination {
    type: PaginationType;
    param: string;
    responsePaths: {
        results: string | string[];
        totalPages?: string | string[];
        totalResults?: string | string[];
        currentPage?: string | string[];
        nextPage?: string | string[];
        cursor?: string | string[];
    };
    itemsPerPage?: number;
    maxPages?: number;
    totalResultsType?: 'string' | 'number';
}

// ─── Field Transforms ────────────────────────────────────────────────────────

export type PluginFieldTransformType = 'prefix' | 'lookup_map';

export interface PluginFieldTransform {
    type: PluginFieldTransformType;
    value?: string;
    lookup?: string;
}

// ─── Schema Mapper Entry ─────────────────────────────────────────────────────

export type PluginSchemaMapperEntry = Record<string, string | string[]>;

// ─── Transformer ─────────────────────────────────────────────────────────────

/**
 * Custom transformer function signature.
 * Receives the raw items array and returns the transformed array.
 */
export type PluginTransformerFn = (items: Record<string, unknown>[]) => Record<string, unknown>[] | Promise<Record<string, unknown>[]>;

// ─── Detail lookup ───────────────────────────────────────────────────────────

/**
 * Fetches ONE stored entity's current record from its source, so the entity
 * refresher can update it without re-running a search.
 */
export interface PluginEndpointDetail {
    /** Request path; `{id}` is replaced with the id resolved via `idFrom`. e.g. `/movie/{id}`. */
    path: string;
    /** Dot path on the stored entity that yields the id, e.g. `itemInfo.id`. */
    idFrom: string;
    /**
     * Optional regex with one capture group, applied to the value at `idFrom`
     * to extract the id (e.g. `(\d+)$` to pull the id off a canonical URL).
     */
    idPattern?: string;
    method?: 'GET';
    params?: Record<string, string>;
    /** Where the record sits in the response body. Default: the whole body. */
    responsePath?: string | string[];
}

// ─── Endpoint ────────────────────────────────────────────────────────────────

export interface PluginEndpoint {
    name: string;
    category: string;
    /**
     * Finer classification for items from this endpoint (e.g. "Movie", "Person").
     * Populated onto the persisted entity's `subcategory` for non-ai sources;
     * ai_enriched sources derive it via AI instead.
     */
    subcategory?: string;
    path: string;
    method: 'GET' | 'POST';
    params?: Record<string, string>;
    searchParam: string;
    pagination: PluginPagination;
    fieldTransforms?: Record<string, PluginFieldTransform>;
    schemaMapper?: PluginSchemaMapperEntry[];
    /**
     * Transformer to use for response processing.
     * - "schemaMapper" (default): uses the built-in schemaMapper + fieldTransforms pipeline
     * - Any other string: loads a custom .mjs transformer file from the plugin directory
     */
    transformer?: string;
    /** How to re-fetch a single entity from this endpoint (used by the refresher). */
    detail?: PluginEndpointDetail;
}

// ─── Schema ──────────────────────────────────────────────────────────────────

export type PluginSchemaFieldType = 'String' | 'Number' | 'Boolean' | 'Date' | '[String]' | '[Number]';

export interface PluginSchema {
    key: string;
    description: string;
    fields: Record<string, PluginSchemaFieldType | string>;
}

// ─── Behavior (AI enrichment) ────────────────────────────────────────────────

export interface PluginBehavior {
    type: 'standard' | 'ai_enriched';
    crawl?: {
        enabled: boolean;
        concurrency?: number;
        /** Per-request fetch timeout in ms. Default: 60_000. */
        timeoutMs?: number;
        /** Max bytes to read from a page response before truncating. Default: 500_000. */
        maxContentLength?: number;
        /** Max chars of extracted text to keep after parsing. Default: 8_000. */
        maxTextLength?: number;
    };
    imageUrlFallback?: {
        sourcePath: string[];
        fallbackFromMeta: string;
    };
}

// ─── Plugin Manifest ─────────────────────────────────────────────────────────

export interface PluginManifest {
    name: string;
    displayName: string;
    version: string;
    /** Whether this plugin is enabled. Default: true */
    enabled?: boolean;
    auth: PluginAuth;
    baseUrl: string;
    trustScore: PluginTrustScore;
    idProps: string[];
    /** Whether to persist search results to the database. Default: true */
    persist?: boolean;
    lookups?: Record<string, PluginLookup>;
    behavior?: PluginBehavior;
    endpoints: PluginEndpoint[];
    /**
     * @deprecated Plugins no longer declare their own schemas. Each endpoint's
     * `category` references a built-in schema in the schema registry (or
     * "inferenced" for AI classification). Kept optional for backward compat.
     */
    schemas?: PluginSchema[];
}
