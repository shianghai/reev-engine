/**
 * AI service types for classification and extraction.
 */

// ─── Category Keys ───────────────────────────────────────────────────────────

/**
 * Category key for schema classification.
 * Now a plain string to support dynamically registered plugin categories.
 * Runtime validation is handled via `isValidCategoryKey()` in schema_registry.
 */
export type CategoryKey = string;

// ─── AI Service Options ─────────────────────────────────────────────────────

export interface AIServiceOptions {
    apiKey?: string;
    model?: string;
    timeout?: number;
    /** Maximum burst of concurrent AI API calls (default: 10). */
    rateLimitBurst?: number;
    /** Tokens refilled per second (default: 3). */
    rateLimitRefillRate?: number;
}

// ─── Classification & Extraction ─────────────────────────────────────────────

export interface ClassifyAndExtractParams {
    searchPhrase: string;
    pageText: string;
    pageMeta: PageMeta;
    searchResult: GoogleSearchResultItem;
    /**
     * The endpoint's declared category. When it is a concrete registry schema,
     * that schema is used directly. When omitted or "inferenced", the AI
     * classifies the content into a registry category first.
     */
    category?: string;
    /**
     * Category already resolved for this item by {@link AIService.classifyBatch}.
     * When set, the per-item classify call is skipped entirely — halving the LLM
     * calls on the ai_enriched path.
     */
    preClassified?: CategoryKey | null;
}

/** One item's worth of classification input, for the batched classify call. */
export interface ClassifyBatchItem {
    index: number;
    searchPhrase: string;
    title?: string | undefined;
    url?: string | undefined;
    snippet?: string | undefined;
    pageText: string;
}

export interface ClassifyAndExtractResult {
    category: CategoryKey;
    extractedData: Record<string, unknown> | null;
    aiContext: AIContext | null;
}

export interface AIContext {
    ai_summary: string | null;
    ai_keywords: string[];
    ai_sentiment: 'positive' | 'negative' | 'neutral' | 'mixed';
    ai_relevance_score: number | null;
    ai_content_quality: 'high' | 'medium' | 'low';
    ai_language: string | null;
}

// ─── Page Crawler ────────────────────────────────────────────────────────────

export interface PageMeta {
    title: string | null;
    metaDescription: string | null;
    metaKeywords: string | null;
    ogTitle: string | null;
    ogDescription: string | null;
    ogType: string | null;
    ogImage: string | null;
    canonical: string | null;
}

export interface CrawlResult {
    text: string;
    meta: PageMeta;
}

export interface PageCrawlerOptions {
    timeout?: number;
    maxContentLength?: number;
    maxTextLength?: number;
    /**
     * How long a crawled page stays valid, in hours. Taken from the plugin
     * manifest's `refreshIntervalHours` — how stale a page may be is a property
     * of the source, not of the cache. 0 (the default) disables caching.
     */
    cacheTtlHours?: number;
}

// ─── Google Search ───────────────────────────────────────────────────────────

export interface GoogleSearchResultItem {
    title?: string;
    link?: string;
    snippet?: string;
    displayLink?: string;
    pagemap?: {
        cse_image?: Array<{ src: string }>;
        cse_thumbnail?: Array<{ src: string }>;
    };
    [key: string]: unknown;
}

export interface EnrichedSearchResult extends GoogleSearchResultItem {
    _classifiedCategory: CategoryKey | null;
    _extractedData: Record<string, unknown> | null;
    _aiContext: AIContext | null;
}

// ─── Chat Completion ─────────────────────────────────────────────────────────

export interface ChatCompletionOptions {
    temperature?: number;
    max_tokens?: number;
}
