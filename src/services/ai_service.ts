import axios, { type AxiosInstance } from 'axios';
import { getCategoryList, getCategoryFields, getCategoryKeys } from '../schemas/schema_registry.js';
import logger from '../utils/logger.js';
import { TokenBucket } from '../utils/rate_limiter.js';
import { config } from '../config.js';
import { AI_CLASSIFY_TEXT_LIMIT } from '../constants.js';
import type {
    CategoryKey,
    AIServiceOptions,
    ClassifyAndExtractParams,
    ClassifyAndExtractResult,
    AIContext,
    ChatCompletionOptions,
} from '../types/ai.js';

/**
 * MCP-style AI service that analyses crawled page content,
 * classifies it into an entity category, and extracts schema-specific fields.
 *
 * Uses an OpenAI-compatible chat completions API.
 */
export default class AIService {
    private readonly apiKey: string | undefined;
    private readonly model: string;
    private readonly client: AxiosInstance;
    private readonly _categoryList: Record<CategoryKey, string>;
    private readonly _categoryKeys: CategoryKey[];
    private readonly rateLimiter: TokenBucket;

    constructor(options: AIServiceOptions = {}) {
        this.apiKey = options.apiKey || config.AI_API_KEY;
        const baseUrl = options.baseUrl || config.AI_BASE_URL;
        this.model = options.model || config.AI_MODEL;
        const timeout = options.timeout ?? 30_000;

        // Token-bucket rate limiter to prevent overwhelming the AI API
        // during concurrent page crawling (e.g. 5 pages × 2 calls each).
        const maxTokens = options.rateLimitBurst ?? config.AI_RATE_LIMIT_BURST;
        const refillRate = options.rateLimitRefillRate ?? config.AI_RATE_LIMIT_REFILL_RATE;
        this.rateLimiter = new TokenBucket(maxTokens, refillRate);

        if (!this.apiKey) {
            logger.warn('AIService: No AI_API_KEY provided. AI analysis will be skipped.');
        }

        this.client = axios.create({
            baseURL: baseUrl,
            timeout,
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${this.apiKey}`,
            },
        });

        this._categoryList = getCategoryList();
        this._categoryKeys = getCategoryKeys();
    }

    get isConfigured(): boolean {
        return !!this.apiKey;
    }

    // ─── PUBLIC: classifyAndExtract ──────────────────────────────────────────

    async classifyAndExtract(params: ClassifyAndExtractParams): Promise<ClassifyAndExtractResult | null> {
        if (!this.isConfigured) return null;
        if (!params.pageText || params.pageText.trim().length < 50) return null;

        try {
            const category = await this._classifyContent(params);
            const fields = getCategoryFields(category);

            if (!fields) {
                return { category: 'google', extractedData: null, aiContext: null };
            }

            const { extractedData, aiContext } = await this._extractFields({
                category,
                fields,
                ...params,
            });

            return { category, extractedData, aiContext };
        } catch (error: unknown) {
            logger.error({ error: (error as Error).message }, 'AIService.classifyAndExtract failed');
            return null;
        }
    }

    // ─── PRIVATE: Step 1 – Classify ──────────────────────────────────────────

    private async _classifyContent(params: ClassifyAndExtractParams): Promise<CategoryKey> {
        const categoryListStr = Object.entries(this._categoryList)
            .map(([key, desc]) => `  "${key}": ${desc}`)
            .join('\n');

        const systemPrompt = `You are a content classification engine for a search aggregator called Reev Engine.
Your job is to determine which entity category a web page's content belongs to, in the context of the user's search query.

Available categories:
${categoryListStr}

Rules:
- Pick the single BEST category that describes the primary entity/subject of the page in relation to the search query.
- Use "google" ONLY as a last resort when no other category fits.
- Respond with valid JSON only — no markdown, no explanation.

Response format:
{ "category": "<category_key>" }`;

        const userPrompt = `Search query: "${params.searchPhrase}"
Page title: ${params.pageMeta?.title || params.searchResult?.title || 'Unknown'}
Page URL: ${params.searchResult?.link || 'Unknown'}
Meta description: ${params.pageMeta?.metaDescription || params.searchResult?.snippet || 'None'}

--- Page Content (first ${AI_CLASSIFY_TEXT_LIMIT} chars) ---
${(params.pageText || '').slice(0, AI_CLASSIFY_TEXT_LIMIT)}
--- End ---

Classify this page into the best entity category.`;

        const response = await this._chatCompletion(systemPrompt, userPrompt, {
            temperature: 0.05,
            max_tokens: 60,
        });

        if (!response) return 'google';

        const parsed = JSON.parse(response) as { category?: string };
        const key = (parsed.category || '').toLowerCase().trim();
        return this._categoryKeys.includes(key as CategoryKey) ? (key as CategoryKey) : 'google';
    }

    // ─── PRIVATE: Step 2 – Extract schema fields ─────────────────────────────

    private async _extractFields(params: {
        category: CategoryKey;
        fields: Record<string, string | Record<string, string>>;
    } & ClassifyAndExtractParams): Promise<{ extractedData: Record<string, unknown> | null; aiContext: AIContext | null }> {
        const fieldsStr = JSON.stringify(params.fields, null, 2);

        const systemPrompt = `You are a data extraction engine for a search aggregator called Reev Engine.
You have classified a web page as belonging to the "${params.category}" entity category.

Your job is to extract as many of the following schema fields as possible from the page content and search result metadata.

Schema fields for "${params.category}":
${fieldsStr}

Rules:
- Extract values from the page text, metadata, and search result info.
- For fields you cannot determine, set them to null.
- For array fields, provide arrays (empty array [] if no data).
- String fields should contain clean text values.
- Number fields should contain numeric values (not strings).
- Boolean fields should be true or false.
- Also produce a brief AI context analysis alongside the extracted data.
- Respond with valid JSON only — no markdown, no explanation.

Response format:
{
  "data": { <extracted schema fields> },
  "ai_context": {
    "ai_summary": "2-3 sentence summary",
    "ai_keywords": ["keyword1", "keyword2"],
    "ai_sentiment": "positive|negative|neutral|mixed",
    "ai_relevance_score": 0.0-1.0,
    "ai_content_quality": "high|medium|low",
    "ai_language": "ISO 639-1 code"
  }
}`;

        const userPrompt = `Search query: "${params.searchPhrase}"
Page title: ${params.pageMeta?.title || params.searchResult?.title || 'Unknown'}
Page URL: ${params.searchResult?.link || 'Unknown'}
Meta description: ${params.pageMeta?.metaDescription || params.searchResult?.snippet || 'None'}
OG type: ${params.pageMeta?.ogType || 'Unknown'}
OG image: ${params.pageMeta?.ogImage || 'None'}

--- Page Content ---
${params.pageText}
--- End of Content ---

Extract the "${params.category}" schema fields and AI context from this page.`;

        const response = await this._chatCompletion(systemPrompt, userPrompt, {
            temperature: 0.1,
            max_tokens: 2000,
        });

        if (!response) return { extractedData: null, aiContext: null };

        const parsed = JSON.parse(response) as {
            data?: Record<string, unknown>;
            ai_context?: Record<string, unknown>;
        };

        return {
            extractedData: this._sanitizeExtracted(parsed.data || {}, params.fields),
            aiContext: this._validateAiContext(parsed.ai_context || {}),
        };
    }

    // ─── HELPERS ─────────────────────────────────────────────────────────────

    private async _chatCompletion(
        systemPrompt: string,
        userPrompt: string,
        options: ChatCompletionOptions = {},
    ): Promise<string | null> {
        await this.rateLimiter.acquire();

        try {
            const response = await this.client.post('/chat/completions', {
                model: this.model,
                messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: userPrompt },
                ],
                temperature: options.temperature ?? 0.1,
                max_tokens: options.max_tokens ?? 800,
                response_format: { type: 'json_object' },
            });

            return (response.data as {
                choices?: Array<{ message?: { content?: string } }>;
            })?.choices?.[0]?.message?.content ?? null;
        } catch (error: unknown) {
            logger.error({ error: (error as Error).message }, 'AIService._chatCompletion failed');
            return null;
        }
    }

    private _sanitizeExtracted(
        data: Record<string, unknown>,
        fields: Record<string, string | Record<string, string>>,
    ): Record<string, unknown> | null {
        if (!data || typeof data !== 'object') return null;

        const sanitized: Record<string, unknown> = {};
        for (const [key, expectedType] of Object.entries(fields)) {
            if (!(key in data) || data[key] === undefined) {
                sanitized[key] = null;
                continue;
            }
            const val = data[key];

            if (typeof expectedType === 'object' && expectedType !== null && !Array.isArray(expectedType)) {
                sanitized[key] = typeof val === 'object' && val !== null ? val : null;
                continue;
            }

            if (expectedType === 'Array') {
                sanitized[key] = Array.isArray(val) ? val : (val != null ? [val] : []);
                continue;
            }

            sanitized[key] = val;
        }

        return sanitized;
    }

    private _validateAiContext(data: Record<string, unknown>): AIContext | null {
        if (!data || typeof data !== 'object') return null;

        const validSentiments = ['positive', 'negative', 'neutral', 'mixed'] as const;
        const validQualities = ['high', 'medium', 'low'] as const;

        return {
            ai_summary: typeof data.ai_summary === 'string' ? data.ai_summary.slice(0, 500) : null,
            ai_keywords: Array.isArray(data.ai_keywords)
                ? data.ai_keywords.slice(0, 10).map(String)
                : [],
            ai_sentiment: (validSentiments as readonly string[]).includes(data.ai_sentiment as string)
                ? (data.ai_sentiment as AIContext['ai_sentiment'])
                : 'neutral',
            ai_relevance_score: typeof data.ai_relevance_score === 'number'
                ? Math.max(0, Math.min(1, data.ai_relevance_score))
                : null,
            ai_content_quality: (validQualities as readonly string[]).includes(data.ai_content_quality as string)
                ? (data.ai_content_quality as AIContext['ai_content_quality'])
                : 'medium',
            ai_language: typeof data.ai_language === 'string' ? data.ai_language.slice(0, 5) : null,
        };
    }
}
