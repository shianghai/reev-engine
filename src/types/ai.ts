/**
 * AI service types for classification and extraction.
 */

// ─── Category Keys ───────────────────────────────────────────────────────────

export type CategoryKey =
    | 'movie' | 'tv_show' | 'music' | 'podcast' | 'video_game' | 'book'
    | 'anime' | 'person' | 'place' | 'country' | 'organization' | 'product'
    | 'recipe' | 'restaurant' | 'news_article' | 'course' | 'academic_paper'
    | 'medical_condition' | 'drug' | 'sport_event' | 'athlete' | 'event'
    | 'animal' | 'plant' | 'chemical_element' | 'software' | 'hardware'
    | 'vehicle' | 'real_estate' | 'job_listing' | 'stock' | 'cryptocurrency'
    | 'hotel' | 'flight' | 'tourist_attraction' | 'fashion_item' | 'artwork'
    | 'legal_document' | 'government_entity' | 'weather'
    | 'social_media_profile' | 'social_media_post' | 'google';

// ─── AI Service Options ─────────────────────────────────────────────────────

export interface AIServiceOptions {
    apiKey?: string;
    baseUrl?: string;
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
