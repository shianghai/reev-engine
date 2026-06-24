/**
 * Config-driven ApiWrapper implementation.
 *
 * Implements all 6 abstract methods of ApiWrapper purely from plugin config.
 * Handles standard REST APIs and AI-enriched APIs (with page crawling).
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ApiWrapper from '../classes/api_wrapper.js';
import PageCrawler from '../classes/page_crawler.js';
import AIService from '../services/ai_service.js';
import { CredentialManager } from './credential_manager.js';
import logger from '../utils/logger.js';
import type { AxiosResponse } from 'axios';
import type { SchemaMapperEntry } from '../types/config.js';
import type { ParsedApiResponse } from '../types/engine.js';
import type {
    PluginManifest,
    PluginEndpoint,
    PluginLookup,
    PluginTransformerFn,
} from './types.js';
import type { GoogleSearchResultItem, EnrichedSearchResult } from '../types/ai.js';

/**
 * Resolve a value from an object using a dot-separated string or string array path.
 * E.g., resolvePath(obj, ['queries', 'request', '0', 'totalResults'])
 */
function resolvePath(obj: unknown, pathDef: string | string[]): unknown {
    const parts = Array.isArray(pathDef) ? pathDef : pathDef.split('.');
    let current: unknown = obj;

    for (const part of parts) {
        if (current == null || typeof current !== 'object') return undefined;
        // Handle numeric array indices
        const idx = Number(part);
        if (Array.isArray(current) && !Number.isNaN(idx)) {
            current = current[idx];
        } else {
            current = (current as Record<string, unknown>)[part];
        }
    }

    return current;
}

export default class GenericApiWrapper extends ApiWrapper {
    private pluginConfig: PluginManifest;
    private endpointConfig: PluginEndpoint;
    private lookupCache = new Map<string, Map<string | number, string>>();
    private lookupsInitialized = false;
    private pageCrawler?: PageCrawler;
    private aiService?: AIService;
    private credentialManager: CredentialManager;
    private readonly pluginLog;
    private transformerFn: PluginTransformerFn | null = null;
    private transformerLoaded = false;

    constructor(
        apiKey: string,
        baseUrl: string,
        query: string,
        endpointConfig: PluginEndpoint,
        pluginConfig: PluginManifest,
    ) {
        super(apiKey, baseUrl, query);
        this.endpointConfig = endpointConfig;
        this.pluginConfig = pluginConfig;
        this.credentialManager = CredentialManager.getInstance();
        this.pluginLog = logger.child({ plugin: pluginConfig.name, endpoint: endpointConfig.name });

        if (pluginConfig.behavior?.type === 'ai_enriched') {
            const crawl = pluginConfig.behavior.crawl;
            this.pageCrawler = new PageCrawler({
                timeout: crawl?.timeoutMs,
                maxContentLength: crawl?.maxContentLength,
                maxTextLength: crawl?.maxTextLength,
            });
            this.aiService = new AIService();
        }
    }

    // ─── ApiWrapper contract ─────────────────────────────────────────────

    async search(_endpointName: string, page: number): Promise<AxiosResponse> {
        await this.ensureLookups();

        const ep = this.endpointConfig;
        const auth = this.pluginConfig.auth;

        // Build query params
        const params: Record<string, string> = { ...ep.params };

        // Add search term
        params[ep.searchParam] = encodeURIComponent(this.query);

        // Add pagination param
        params[ep.pagination.param] = String(page);

        // Add auth query params if applicable
        const authParams = this.credentialManager.getAuthParams(this.pluginConfig.name, auth);
        Object.assign(params, authParams);

        // Build query string
        const qs = Object.entries(params)
            .map(([k, v]) => `${encodeURIComponent(k)}=${v}`)
            .join('&');

        const url = `${ep.path}?${qs}`;

        // Build headers
        const headers = await this.credentialManager.getAuthHeaders(this.pluginConfig.name, auth);

        try {
            return await this.client.request({
                url,
                method: ep.method || 'GET',
                headers,
            });
        } catch (err: unknown) {
            // Retry once on 401 with refreshed token
            if (this.isUnauthorizedError(err) && auth.type === 'oauth2') {
                this.pluginLog.warn('Got 401, refreshing OAuth2 token and retrying');
                await this.credentialManager.refreshToken(this.pluginConfig.name, auth);

                const refreshedHeaders = await this.credentialManager.getAuthHeaders(this.pluginConfig.name, auth);
                return this.client.request({
                    url,
                    method: ep.method || 'GET',
                    headers: refreshedHeaders,
                });
            }

            // Coerce any thrown error into an AxiosResponse-shaped object so downstream
            // consumers can handle it uniformly. If the error already carries a response
            // (AxiosError), surface it; otherwise synthesise a 0-status response.
            const axiosErr = err as { response?: AxiosResponse; config?: AxiosResponse['config']; message?: string };
            if (axiosErr.response) return axiosErr.response;

            return {
                data: { error: axiosErr.message ?? String(err) },
                status: 0,
                statusText: axiosErr.message ?? 'Request failed',
                headers: {},
                config: axiosErr.config ?? ({} as AxiosResponse['config']),
            };
        }
    }

    async parseResponse(response: unknown, _schemaMapper?: SchemaMapperEntry[]): Promise<ParsedApiResponse | null> {
        try {
            const behavior = this.pluginConfig.behavior?.type ?? 'standard';

            if (behavior === 'ai_enriched') {
                return await this.parseAiEnrichedResponse(response);
            }

            return await this.parseStandardResponse(response);
        } catch (err) {
            this.pluginLog.error({ err }, 'Failed to parse response');
            return null;
        }
    }

    handleError(error: unknown): void {
        if (this.isUnauthorizedError(error)) {
            this.pluginLog.error({ error }, 'Authentication failure (401)');
        } else {
            this.pluginLog.error({ error }, 'API error');
        }
    }

    getTotalPages(response: unknown): number {
        const pag = this.endpointConfig.pagination;
        const paths = pag.responsePaths;

        if (paths.totalPages) {
            const val = resolvePath(response, paths.totalPages);
            return typeof val === 'number' ? val : 0;
        }

        if (paths.totalResults) {
            let totalResults = resolvePath(response, paths.totalResults);
            if (pag.totalResultsType === 'string' && typeof totalResults === 'string') {
                totalResults = parseInt(totalResults, 10);
            }
            if (typeof totalResults === 'number' && pag.itemsPerPage) {
                const pages = Math.ceil(totalResults / pag.itemsPerPage);
                return pag.maxPages ? Math.min(pages, pag.maxPages) : pages;
            }
        }

        return 0;
    }

    getCurrentPage(response: unknown): number {
        const paths = this.endpointConfig.pagination.responsePaths;
        if (paths.currentPage) {
            const val = resolvePath(response, paths.currentPage);
            return typeof val === 'number' ? val : 0;
        }
        return 0;
    }

    getNextPage(response: unknown): number {
        const paths = this.endpointConfig.pagination.responsePaths;

        if (paths.nextPage) {
            const val = resolvePath(response, paths.nextPage);
            if (typeof val === 'number') return val;
            if (typeof val === 'string') return parseInt(val, 10) || 0;
            return 0;
        }

        // Default: current page + 1
        const current = this.getCurrentPage(response);
        return current > 0 ? current + 1 : 0;
    }

    // ─── Standard Response Parsing ───────────────────────────────────────

    private async parseStandardResponse(response: unknown): Promise<ParsedApiResponse | null> {
        try {
            console.log("About to transform response for endpoint:", this.endpointConfig.name, "with response:", response);
            const pag = this.endpointConfig.pagination;
            const resultsRaw = resolvePath(response, pag.responsePaths.results);
            const results = Array.isArray(resultsRaw) ? resultsRaw : [];

            if (results.length === 0) return null;

            // Load custom transformer if configured
            await this.ensureTransformer();

            let transformed: Record<string, unknown>[];

            if (this.transformerFn) {
                // Custom transformer: receives raw items, returns transformed items
                transformed = await this.transformerFn(results as Record<string, unknown>[]);
            } else {
                // Default: apply field transforms (schemaMapper is applied downstream)
                transformed = results.map((item: Record<string, unknown>) => {
                    return this.applyFieldTransforms({ ...item });
                });
            }

            return {
                results: transformed,
                currentPage: this.getCurrentPage(response),
                totalPages: this.getTotalPages(response),
            };
        } catch (err) {
            this.pluginLog.error({ err }, 'Failed to parse standard response');
            return null;
        }
    }

    // ─── AI-Enriched Response Parsing ────────────────────────────────────

    private async parseAiEnrichedResponse(response: unknown): Promise<ParsedApiResponse> {
        try {
            const pag = this.endpointConfig.pagination;
            const resultsRaw = resolvePath(response, pag.responsePaths.results);
            const items = (Array.isArray(resultsRaw) ? resultsRaw : []) as GoogleSearchResultItem[];

            const concurrency = this.pluginConfig.behavior?.crawl?.concurrency ?? 5;
            const enrichedResults = await this.batchCrawl(items, concurrency);

            return {
                results: enrichedResults as unknown as Record<string, unknown>[],
                currentPage: this.getCurrentPage(response),
                totalPages: this.getTotalPages(response),
            };
        } catch (err) {
            this.pluginLog.error({ err }, 'Failed to parse AI-enriched response');
            return {
                results: [],
                currentPage: 0,
                totalPages: 0,
            };
        }
    }

    private async batchCrawl(items: GoogleSearchResultItem[], concurrency: number): Promise<EnrichedSearchResult[]> {
        const results: EnrichedSearchResult[] = [];

        try {
            for (let i = 0; i < items.length; i += concurrency) {
                const batch = items.slice(i, i + concurrency);
                try {
                    const enriched = await Promise.all(
                        batch.map((item) => this.crawlAndAnalysePage(item)),
                    );
                    results.push(...enriched);
                } catch (err) {
                    this.pluginLog.error({ err, batchStart: i, batchSize: batch.length }, 'Batch crawl failed');
                    continue; // Skip this batch on error and proceed with the next batches
                }
            }
        } catch (err) {
            this.pluginLog.error({ err }, 'Batch crawl aborted');
        }

        return results;
    }

    private async crawlAndAnalysePage(item: GoogleSearchResultItem): Promise<EnrichedSearchResult> {
        try {
            const url = item.link;
            if (!url || !this.pageCrawler || !this.aiService) {
                return { ...item, _classifiedCategory: null, _extractedData: null, _aiContext: null };
            }

            const crawled = await this.pageCrawler.crawl(url);
            if (!crawled) {
                return { ...item, _classifiedCategory: null, _extractedData: null, _aiContext: null };
            }

            const result = await this.aiService.classifyAndExtract({
                searchPhrase: this.query,
                pageText: crawled.text,
                pageMeta: crawled.meta,
                searchResult: item,
            });

            const enriched: EnrichedSearchResult = {
                ...item,
                _classifiedCategory: result?.category || null,
                _extractedData: result?.extractedData || null,
                _aiContext: result?.aiContext || null,
            };

            // Image URL fallback from crawled metadata
            const fallbackConfig = this.pluginConfig.behavior?.imageUrlFallback;
            if (fallbackConfig && !enriched.pagemap?.cse_image && crawled.meta.ogImage) {
                enriched.pagemap = enriched.pagemap || {};
                enriched.pagemap.cse_image = [{ src: crawled.meta.ogImage }];
            }

            return enriched;
        } catch (err) {
            this.pluginLog.error({ err, url: item.link }, 'Failed to crawl and analyse page');
            return { ...item, _classifiedCategory: null, _extractedData: null, _aiContext: null };
        }
    }

    // ─── Transformer Loading ────────────────────────────────────────────

    private async ensureTransformer(): Promise<void> {
        if (this.transformerLoaded) return;
        this.transformerLoaded = true;

        const transformerName = this.endpointConfig.transformer;

        // No transformer or "schemaMapper" means use the default field-transforms pipeline
        if (!transformerName || transformerName === 'schemaMapper') return;

        const pluginsDir = process.env.PLUGINS_DIR || './plugins';
        const transformerPath = path.resolve(pluginsDir, this.pluginConfig.name, `${transformerName}.mjs`);

        try {
            const fileUrl = pathToFileURL(transformerPath).href;
            const mod = await import(fileUrl) as { default?: PluginTransformerFn; transform?: PluginTransformerFn };
            const fn = mod.default ?? mod.transform;

            if (typeof fn !== 'function') {
                this.pluginLog.error({ transformerPath }, 'Transformer module does not export a default or transform function');
                return;
            }

            this.transformerFn = fn;
            this.pluginLog.debug({ transformer: transformerName }, 'Custom transformer loaded');
        } catch (err) {
            this.pluginLog.error({ transformerPath, err }, 'Failed to load custom transformer');
        }
    }

    // ─── Field Transforms ────────────────────────────────────────────────

    private applyFieldTransforms(item: Record<string, unknown>): Record<string, unknown> {
        const transforms = this.endpointConfig.fieldTransforms;
        if (!transforms) return item;

        for (const [fieldName, transform] of Object.entries(transforms)) {
            const value = item[fieldName];

            if (transform.type === 'prefix' && transform.value && typeof value === 'string') {
                item[fieldName] = transform.value + value;
            }

            if (transform.type === 'lookup_map' && transform.lookup) {
                const lookupMap = this.lookupCache.get(transform.lookup);
                if (lookupMap && Array.isArray(value)) {
                    item[fieldName] = value.map((id) => lookupMap.get(id) ?? id);
                }
            }
        }

        return item;
    }

    // ─── Lookups ─────────────────────────────────────────────────────────

    private async ensureLookups(): Promise<void> {
        if (this.lookupsInitialized || !this.pluginConfig.lookups) return;
        this.lookupsInitialized = true;

        for (const [name, lookupConfig] of Object.entries(this.pluginConfig.lookups)) {
            try {
                await this.fetchLookup(name, lookupConfig);
            } catch (err) {
                this.pluginLog.error({ lookup: name, err }, 'Failed to fetch lookup');
            }
        }
    }

    private async fetchLookup(name: string, config: PluginLookup): Promise<void> {
        const auth = this.pluginConfig.auth;

        // Build params
        const params: Record<string, string> = { ...config.params };
        const authParams = this.credentialManager.getAuthParams(this.pluginConfig.name, auth);
        Object.assign(params, authParams);

        const qs = Object.entries(params)
            .map(([k, v]) => `${encodeURIComponent(k)}=${v}`)
            .join('&');

        const url = qs ? `${config.path}?${qs}` : config.path;

        const headers = await this.credentialManager.getAuthHeaders(this.pluginConfig.name, auth);
        const response = await this.client.request({ url, method: 'GET', headers });

        const items = resolvePath(response.data, config.responsePath);
        if (!Array.isArray(items)) {
            this.pluginLog.warn({ lookup: name }, 'Lookup response is not an array');
            return;
        }

        const map = new Map<string | number, string>();
        for (const item of items) {
            const key = (item as Record<string, unknown>)[config.keyField];
            const value = (item as Record<string, unknown>)[config.valueField];
            if (key != null && value != null) {
                map.set(key as string | number, String(value));
            }
        }

        this.lookupCache.set(name, map);
        this.pluginLog.debug({ lookup: name, entries: map.size }, 'Lookup cached');
    }

    // ─── Helpers ─────────────────────────────────────────────────────────

    private isUnauthorizedError(err: unknown): boolean {
        if (!err || typeof err !== 'object') return false;
        const e = err as { response?: { status?: number } };
        return e.response?.status === 401;
    }
}
