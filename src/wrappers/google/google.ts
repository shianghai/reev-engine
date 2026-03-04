import ApiWrapper from '../../classes/api_wrapper.js';
import PageCrawler from '../../classes/page_crawler.js';
import AIService from '../../services/ai_service.js';
import logger from '../../utils/logger.js';
import { GOOGLE_CRAWL_CONCURRENCY } from '../../constants.js';
import { config } from '../../config.js';
import type { AxiosResponse } from 'axios';
import type {
    GoogleSearchResultItem,
    EnrichedSearchResult,
    ClassifyAndExtractResult,
} from '../../types/ai.js';
import type { ParsedApiResponse } from '../../types/engine.js';
import type { SchemaMapperEntry } from '../../types/config.js';

interface GoogleApiResponse {
    queries: {
        request: Array<{ totalResults: string; startIndex: number }>;
        nextPage?: Array<{ startIndex: number }>;
    };
    items?: GoogleSearchResultItem[];
}

/**
 * Google Custom Search API wrapper with page crawling and AI enrichment.
 */
export default class Google extends ApiWrapper {
    private pageCrawler: PageCrawler;
    private aiService: AIService;

    constructor(apiKey: string, baseUrl: string, query: string) {
        super(apiKey, baseUrl, query);
        this.pageCrawler = new PageCrawler();
        this.aiService = new AIService();
    }

    // ─── ApiWrapper contract ─────────────────────────────────────────────

    async search(endpointName: string, page: number): Promise<AxiosResponse> {
        if (endpointName === 'searchGoogle') return this.searchGoogle(page);
        throw new Error(`Google: unknown endpoint "${endpointName}"`);
    }

    async parseResponse(response: unknown, _schemaMapper?: SchemaMapperEntry[]): Promise<ParsedApiResponse> {
        return this.parseGoogleResponseWithCrawl(response as GoogleApiResponse);
    }

    handleError(error: unknown): void {
        this.handleGoogleError(error as { error: { code: number; errors: Array<{ reason: string }> } });
    }

    getTotalPages(response: unknown): number {
        return this._getTotalPages(response as GoogleApiResponse);
    }

    getCurrentPage(response: unknown): number {
        return this._getCurrentPage(response as GoogleApiResponse);
    }

    getNextPage(response: unknown): number {
        return this._getNextPage(response as GoogleApiResponse);
    }

    // ─── Internal search methods ─────────────────────────────────────────

    private async searchGoogle(page: number): Promise<AxiosResponse> {
        const cxId = config.GOOGLE_CX_ID;
        const url = `/customsearch/v1?c2coff=1&cx=${cxId}&key=${this.apiKey}&exactTerms=${encodeURIComponent(this.query)}&start=${page}`;
        return super.makeRequest(url);
    }

    /**
     * Crawls a page URL, classifies its content, and extracts schema-specific fields.
     */
    async crawlAndAnalysePage(searchResultItem: GoogleSearchResultItem): Promise<EnrichedSearchResult> {
        const url = searchResultItem.link;
        if (!url) return { ...searchResultItem, _classifiedCategory: null, _extractedData: null, _aiContext: null };

        const crawled = await this.pageCrawler.crawl(url);
        if (!crawled) return { ...searchResultItem, _classifiedCategory: null, _extractedData: null, _aiContext: null };

        const result: ClassifyAndExtractResult | null = await this.aiService.classifyAndExtract({
            searchPhrase: this.query,
            pageText: crawled.text,
            pageMeta: crawled.meta,
            searchResult: searchResultItem,
        });

        const enriched: EnrichedSearchResult = {
            ...searchResultItem,
            _classifiedCategory: result?.category || null,
            _extractedData: result?.extractedData || null,
            _aiContext: result?.aiContext || null,
        };

        // Use OG image if search result didn't have one
        if (!enriched.pagemap?.cse_image && crawled.meta.ogImage) {
            enriched.pagemap = enriched.pagemap || {};
            enriched.pagemap.cse_image = [{ src: crawled.meta.ogImage }];
        }

        return enriched;
    }

    /**
     * Parses a Google search response and enriches each result via AI.
     */
    async parseGoogleResponseWithCrawl(response: GoogleApiResponse, _schemaMapper?: SchemaMapperEntry[]): Promise<ParsedApiResponse> {
        const items = response.items || [];
        const enrichedResults = await this._batchCrawl(items, GOOGLE_CRAWL_CONCURRENCY);

        return {
            results: enrichedResults as unknown as Record<string, unknown>[],
            currentPage: this._getCurrentPage(response),
            totalPages: this._getTotalPages(response),
        };
    }

    private async _batchCrawl(items: GoogleSearchResultItem[], concurrency = 5): Promise<EnrichedSearchResult[]> {
        const results: EnrichedSearchResult[] = [];
        for (let i = 0; i < items.length; i += concurrency) {
            const batch = items.slice(i, i + concurrency);
            const enriched = await Promise.all(
                batch.map((item) => this.crawlAndAnalysePage(item)),
            );
            results.push(...enriched);
        }
        return results;
    }

    parseGoogleResponse(response: GoogleApiResponse): ParsedApiResponse {
        return {
            results: (response.items || []) as unknown as Record<string, unknown>[],
            currentPage: this._getCurrentPage(response),
            totalPages: this._getTotalPages(response),
        };
    }

    private handleGoogleError(error: { error: { code: number; errors: Array<{ reason: string }> } }): void {
        switch (error.error.code) {
            case 400:
                error.error.errors.forEach((element) => {
                    if (element.reason === 'badRequest') {
                        logger.error('Google Search Json Api restricts search to only 100 records');
                    }
                    logger.error({ element }, 'Google Api Error');
                });
                break;
        }
    }

    private _getTotalPages(response: GoogleApiResponse): number {
        const totalResults = parseInt(response.queries.request[0]!.totalResults, 10);
        // Google CSE limits: 10 results per page, max startIndex = 91 (10 pages)
        return Math.min(Math.ceil(totalResults / 10), 10);
    }

    private _getCurrentPage(response: GoogleApiResponse): number {
        return response.queries.request[0]!.startIndex;
    }

    private _getNextPage(response: GoogleApiResponse): number {
        return response.queries.nextPage?.[0]?.startIndex ?? 0;
    }
}
