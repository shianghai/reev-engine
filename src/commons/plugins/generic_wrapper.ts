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
import { config } from '../config.js';
import { INFERENCED_CATEGORY } from './manifest_validator.js';
import type { CrawlResult, CategoryKey } from '../types/ai.js';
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

/** Outcome of re-fetching a single stored entity from its source. */
export type DetailResult =
    | { status: 'ok'; data: ParsedApiResponse }
    | { status: 'gone' }
    | { status: 'unsupported' };

/**
 * Resolves the source-side id of a stored entity: reads the dot path `idFrom`
 * off it and, when `idPattern` is given, extracts capture group 1.
 */
export function resolveDetailId(
    entity: Record<string, unknown>,
    idFrom: string,
    idPattern?: string,
): string | null {
    const value = resolvePath(entity, idFrom);
    if (typeof value !== 'string' && typeof value !== 'number') return null;
    const text = String(value);
    if (!idPattern) return text || null;
    const match = new RegExp(idPattern).exec(text);
    return match?.[1] ?? null;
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
                // The source's own declared freshness window doubles as the
                // crawl cache's TTL — Google declares 12 hours.
                cacheTtlHours: pluginConfig.trustScore?.refreshIntervalHours
                    ?? config.CRAWL_CACHE_DEFAULT_HOURS,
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

    // ─── Entity refresh ──────────────────────────────────────────────────

    /**
     * Re-fetches ONE stored entity from its source's detail endpoint.
     *
     * Reuses the search path's auth, lookups, field transforms and custom
     * transformer, so the record comes back in exactly the shape a search
     * result does and flows through the same pipeline.
     *
     * Returns `gone` for a 404/410 (the source no longer has the record) and
     * `unsupported` when the endpoint has no `detail` block or the id cannot be
     * resolved. Other failures throw, so the caller can back off.
     */
    async fetchDetail(
        _endpointName: string,
        entity: Record<string, unknown>,
    ): Promise<DetailResult> {
        const detail = this.endpointConfig.detail;
        if (!detail) return { status: 'unsupported' };

        const id = resolveDetailId(entity, detail.idFrom, detail.idPattern);
        if (!id) return { status: 'unsupported' };

        await this.ensureLookups();

        const auth = this.pluginConfig.auth;
        const params: Record<string, string> = { ...detail.params };
        Object.assign(params, this.credentialManager.getAuthParams(this.pluginConfig.name, auth));

        const qs = Object.entries(params)
            .map(([k, v]) => `${encodeURIComponent(k)}=${v}`)
            .join('&');
        const base = detail.path.replace('{id}', encodeURIComponent(id));
        const url = qs ? `${base}?${qs}` : base;

        const headers = await this.credentialManager.getAuthHeaders(this.pluginConfig.name, auth);
        const response = await this.client.request({
            url,
            method: detail.method ?? 'GET',
            headers,
            validateStatus: () => true,
        });

        if (response.status === 404 || response.status === 410) return { status: 'gone' };
        if (response.status < 200 || response.status >= 300) {
            throw new Error(`detail request failed with HTTP ${response.status}`);
        }

        const raw = detail.responsePath ? resolvePath(response.data, detail.responsePath) : response.data;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            throw new Error('detail response did not contain a record');
        }

        await this.ensureTransformer();
        const record = raw as Record<string, unknown>;
        const results = this.transformerFn
            ? await this.transformerFn([record])
            : [this.applyFieldTransforms({ ...record })];

        return {
            status: 'ok',
            data: { results, rawResults: [record], currentPage: 1, totalPages: 1 },
        };
    }

    /**
     * Re-crawls an `ai_enriched` entity's page (bypassing the crawl cache) and
     * runs the same extraction a search would. Returns `unsupported` for a
     * source that does not crawl.
     */
    async recrawl(entity: Record<string, unknown>): Promise<DetailResult> {
        const url = typeof entity['url'] === 'string' ? entity['url'] : undefined;
        if (!url || !this.pageCrawler || !this.aiService) return { status: 'unsupported' };

        const page = await this.pageCrawler.crawl(url, { bypassCache: true });
        if (!page) throw new Error(`recrawl failed for ${url}`);

        const item: GoogleSearchResultItem = {
            title: typeof entity['name'] === 'string' ? entity['name'] : url,
            link: url,
            snippet: typeof entity['description'] === 'string' ? entity['description'] : '',
        } as GoogleSearchResultItem;

        const enriched = await this.analysePage(item, page, null);
        return {
            status: 'ok',
            data: {
                results: [enriched as unknown as Record<string, unknown>],
                rawResults: [item as unknown as Record<string, unknown>],
                currentPage: 1,
                totalPages: 1,
            },
        };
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
            this.pluginLog.error({ err: error }, 'Authentication failure (401)');
        } else {
            this.pluginLog.error({ err: error }, 'API error');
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
                rawResults: results as Record<string, unknown>[],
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
                rawResults: items as unknown as Record<string, unknown>[],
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

    /**
     * Crawls a page of results, then enriches them.
     *
     * Crawling happens first for the whole page so the classification of every
     * item can be resolved in ONE call rather than one per item. That halves the
     * LLM calls on this path: ten items used to mean ten classify + ten extract
     * calls queued through a burst-10 / 3-per-second token bucket.
     */
    private async batchCrawl(items: GoogleSearchResultItem[], concurrency: number): Promise<EnrichedSearchResult[]> {
        const crawled: Array<{ item: GoogleSearchResultItem; page: CrawlResult | null }> = [];

        try {
            for (let i = 0; i < items.length; i += concurrency) {
                const batch = items.slice(i, i + concurrency);
                try {
                    const pages = await Promise.all(batch.map(async (item) => ({
                        item,
                        page: item.link && this.pageCrawler ? await this.pageCrawler.crawl(item.link) : null,
                    })));
                    crawled.push(...pages);
                } catch (err) {
                    this.pluginLog.error({ err, batchStart: i, batchSize: batch.length }, 'Batch crawl failed');
                    continue; // Skip this batch on error and proceed with the next batches
                }
            }
        } catch (err) {
            this.pluginLog.error({ err }, 'Batch crawl aborted');
        }

        // One classify call for the whole page. Only for endpoints that do not
        // pin a category — a pinned one never needed classification at all.
        let categories = new Map<number, CategoryKey>();
        const needsClassify = !this.endpointConfig.category
            || this.endpointConfig.category === INFERENCED_CATEGORY;
        if (needsClassify && this.aiService) {
            const classifiable = crawled
                .map(({ item, page }, index) => ({ item, page, index }))
                .filter((e): e is { item: GoogleSearchResultItem; page: CrawlResult; index: number } =>
                    !!e.page && (e.page.text?.trim().length ?? 0) >= 50);

            if (classifiable.length > 0) {
                categories = await this.aiService.classifyBatch(classifiable.map((e) => ({
                    index: e.index,
                    searchPhrase: this.query,
                    title: e.page.meta?.title ?? e.item.title,
                    url: e.item.link,
                    snippet: e.page.meta?.metaDescription ?? e.item.snippet,
                    pageText: e.page.text,
                })));
            }
        }

        const results: EnrichedSearchResult[] = [];
        for (let i = 0; i < crawled.length; i += concurrency) {
            const slice = crawled.slice(i, i + concurrency);
            try {
                const enriched = await Promise.all(slice.map((entry, j) =>
                    this.analysePage(entry.item, entry.page, categories.get(i + j) ?? null),
                ));
                results.push(...enriched);
            } catch (err) {
                this.pluginLog.error({ err, batchStart: i }, 'Batch analyse failed');
            }
        }

        return results;
    }

    /**
     * Extracts schema fields from an already-crawled page.
     *
     * `preClassified` is the category the batched classify call resolved for
     * this item; when set, `classifyAndExtract` skips its own classify call.
     */
    private async analysePage(
        item: GoogleSearchResultItem,
        crawled: CrawlResult | null,
        preClassified: CategoryKey | null,
    ): Promise<EnrichedSearchResult> {
        try {
            if (!crawled || !this.aiService) {
                return { ...item, _classifiedCategory: null, _extractedData: null, _aiContext: null };
            }

            const result = await this.aiService.classifyAndExtract({
                searchPhrase: this.query,
                pageText: crawled.text,
                pageMeta: crawled.meta,
                searchResult: item,
                category: this.endpointConfig.category,
                preClassified,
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

            // Numbers are coerced: the common use of `prefix` is building a
            // canonical URL from a numeric record id (TMDB's `id` → its
            // themoviedb.org page), and requiring a string would silently skip
            // exactly that case.
            if (transform.type === 'prefix' && transform.value
                && (typeof value === 'string' || typeof value === 'number')) {
                item[fieldName] = transform.value + String(value);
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
