import Anthropic from '@anthropic-ai/sdk';
import { getCategoryList, getCategoryFields, getCategoryKeys } from '../schemas/schema_registry.js';
import { INFERENCED_CATEGORY } from '../plugins/manifest_validator.js';
import logger from '../utils/logger.js';
import { TokenBucket } from '../utils/rate_limiter.js';
import { config } from '../config.js';
import { AI_CLASSIFY_TEXT_LIMIT } from '../constants.js';
import { getCachedJson, setCachedJson } from './ai/cache.js';
import { aiBreakerOpen, tripAiBreakerIfFatal } from './ai/breaker.js';

/** Redis namespace for cached classify+extract results (keyed by phrase+category+pageText). */
const CLASSIFY_CACHE_NS = 'ai:classify:';
import type {
    CategoryKey,
    AIServiceOptions,
    ClassifyAndExtractParams,
    ClassifyAndExtractResult,
    ClassifyBatchItem,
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
    private readonly client: Anthropic;
    private readonly maxTokens: number;
    private readonly _categoryList: Record<CategoryKey, string>;
    private readonly _categoryKeys: CategoryKey[];
    private readonly rateLimiter: TokenBucket;
    private readonly baseUrl: string;

    constructor(options: AIServiceOptions = {}) {
        this.apiKey = options.apiKey || config.AI_API_KEY;
        this.model = options.model || config.AI_MODEL;
        this.maxTokens = config.AI_MAX_TOKENS;
        this.baseUrl = config.AI_BASE_URL;

        // Token-bucket rate limiter to prevent overwhelming the AI API
        // during concurrent page crawling (e.g. 5 pages × 2 calls each).
        const burstTokens = options.rateLimitBurst ?? config.AI_RATE_LIMIT_BURST;
        const refillRate = options.rateLimitRefillRate ?? config.AI_RATE_LIMIT_REFILL_RATE;
        this.rateLimiter = new TokenBucket(burstTokens, refillRate);

        if (!this.apiKey) {
            logger.warn('AIService: No AI_API_KEY provided. AI analysis will be skipped.');
        }

        this.client = new Anthropic({
            apiKey: this.apiKey ?? '',
            baseURL: this.baseUrl,
            // Generous per-request timeout (10 min). Anthropic's default is 10 min for
            // non-streaming requests; we set it explicitly so it doesn't get clamped
            // lower by SDK heuristics based on max_tokens. Avoid 2_147_483_647 — it sits
            // at Node's 32-bit setTimeout boundary and the SDK adds jitter on top.
            timeout: 600_000,
            maxRetries: 2,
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

        // Cache on (searchPhrase + endpoint category + result URL): the URL is
        // stable across crawls, whereas page text drifts (ads/timestamps), so
        // keying on the URL actually hits and re-uses the (2×) AI calls. Falls
        // back to a short text prefix when no URL is available.
        const link = (params.searchResult as { link?: string } | undefined)?.link;
        const keyMaterial = link
            ? `${params.searchPhrase}|${params.category ?? ''}|${link}`
            : `${params.searchPhrase}|${params.category ?? ''}|${params.pageText.slice(0, 500)}`;
        const cached = await getCachedJson<ClassifyAndExtractResult>(CLASSIFY_CACHE_NS, keyMaterial);
        if (cached) return cached;

        try {
            // If the endpoint pins a concrete registry category, use it directly;
            // only "inferenced" (or an unset category) asks the AI to classify.
            // Precedence: a category the endpoint pinned, then one already
            // resolved by the batched classify call, and only then a per-item
            // classify — which is the call this path exists to avoid.
            const pinned = params.category && params.category !== INFERENCED_CATEGORY ? params.category : null;
            const category = pinned && getCategoryFields(pinned)
                ? (pinned as CategoryKey)
                : (params.preClassified ?? await this._classifyContent(params));
            const fields = getCategoryFields(category);

            let result: ClassifyAndExtractResult;
            if (!fields) {
                result = { category: 'Unknown', extractedData: null, aiContext: null };
            } else {
                const { extractedData, aiContext } = await this._extractFields({
                    category,
                    fields,
                    ...params,
                });
                result = { category, extractedData, aiContext };
            }

            await setCachedJson(CLASSIFY_CACHE_NS, keyMaterial, result);
            return result;
        } catch (error: unknown) {
            logger.error({ error: (error as Error).message }, 'AIService.classifyAndExtract failed');
            return null;
        }
    }

    /**
     * Classifies a whole page of results in ONE call.
     *
     * Classification needs only a title, URL, snippet and a short text prefix —
     * so asking about ten items separately spends ten trips through a token
     * bucket of burst 10 / refill 3-per-second (roughly 7 s of pure queueing for
     * a page, before any per-call latency) to answer a question that fits in a
     * single prompt.
     *
     * Returns a map of input index → category. A missing or out-of-range index
     * is simply absent, never guessed: the caller falls back to a per-item
     * classify for those.
     */
    async classifyBatch(items: ClassifyBatchItem[]): Promise<Map<number, CategoryKey>> {
        const out = new Map<number, CategoryKey>();
        if (!this.isConfigured || items.length === 0) return out;

        const categoryListStr = Object.entries(this._categoryList)
            .map(([key, desc]) => `  "${key}": ${desc}`)
            .join('\n');

        const systemPrompt = `You are a content classification engine for a search aggregator called Reev Engine.
For EACH numbered page below, determine which entity category its primary subject belongs to, in the context of the user's search query.

Available categories:
${categoryListStr}

Rules:
- Pick the single BEST category per page.
- Use "Unknown" ONLY as a last resort when no other category fits.
- Return one object per numbered input, using the SAME index.
- Respond with valid JSON only — no markdown, no explanation.

Response format:
{ "items": [{ "index": <number>, "category": "<category_key>" }] }`;

        const perItemLimit = Math.max(
            200,
            Math.floor(AI_CLASSIFY_TEXT_LIMIT / Math.max(1, items.length)),
        );

        const userPrompt = items.map((item) => [
            `--- Page ${item.index} ---`,
            `Search query: "${item.searchPhrase}"`,
            `Title: ${item.title || 'Unknown'}`,
            `URL: ${item.url || 'Unknown'}`,
            `Description: ${item.snippet || 'None'}`,
            `Content: ${(item.pageText || '').slice(0, perItemLimit)}`,
        ].join('\n')).join('\n\n');

        try {
            const response = await this._chatCompletion(systemPrompt, userPrompt, {
                max_tokens: Math.min(2000, 100 + items.length * 40),
            });
            if (!response) return out;

            const parsed = JSON.parse(response) as { items?: Array<{ index?: number; category?: string }> };
            for (const entry of parsed.items ?? []) {
                if (typeof entry.index !== 'number') continue;
                const key = (entry.category || '').toLowerCase().trim();
                if (this._categoryKeys.includes(key as CategoryKey)) {
                    out.set(entry.index, key as CategoryKey);
                }
            }
        } catch (error: unknown) {
            logger.error(
                { error: (error as Error).message },
                'AIService.classifyBatch failed — falling back to per-item classification',
            );
        }

        return out;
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
-- Use "Unknown" ONLY as a last resort when no other category fits.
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

      

        try {
            const response = await this._chatCompletion(systemPrompt, userPrompt, {
                max_tokens: 200,
            });

            if (!response) return 'Unknown';
            const parsed = JSON.parse(response) as { category?: string };
            const key = (parsed.category || '').toLowerCase().trim();
            return this._categoryKeys.includes(key as CategoryKey) ? (key as CategoryKey) : 'Unknown';
        } catch (error: unknown) {
            logger.error(
                { error: (error as Error).message },
                'AIService._classifyContent: failed to parse JSON response',
            );
            return 'Unknown';
        }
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

        try {

            const response = await this._chatCompletion(systemPrompt, userPrompt, {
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
        } catch (error: unknown) {
            logger.error(
                { error: (error as Error).message,  },
                'AIService._extractFields: failed to parse JSON response',
            );
            return { extractedData: null, aiContext: null };
        }
    }

    // ─── HELPERS ─────────────────────────────────────────────────────────────

    private async _chatCompletion(
        systemPrompt: string,
        userPrompt: string,
        options: ChatCompletionOptions = {},
    ): Promise<string | null> {
        // The provider already rejected our credentials; the SDK would retry
        // twice more per call, and every crawled page makes two calls.
        if (aiBreakerOpen()) return null;

        await this.rateLimiter.acquire();

        try {
            const response = await this.client.messages.create({
                model: this.model,
                system: systemPrompt,
                messages: [
                    { role: 'user', content: userPrompt },
                ],
                max_tokens: options.max_tokens ?? this.maxTokens,
            });

            const textBlock = response.content.find(b => b.type === 'text');
            if (!textBlock || textBlock.type !== 'text') return null;

            return this._extractJson(textBlock.text);
        } catch (error: unknown) {
            tripAiBreakerIfFatal(error);
            logger.error({ error: (error as Error).message }, 'AIService._chatCompletion failed');
            return null;
        }
    }

    /**
     * Extracts a JSON object/array from a model response that may include
     * surrounding prose or ```json fences. Always returns a string that is
     * safe to pass to JSON.parse (falls back to "{}" when nothing parseable
     * can be found).
     */
    private _extractJson(text: string): string {
        try {
            if (typeof text !== 'string' || text.length === 0) return '{}';

            const tryParse = (candidate: string): string | null => {
                const trimmed = candidate.trim();
                if (!trimmed) return null;
                try {
                    JSON.parse(trimmed);
                    return trimmed;
                } catch {
                    return null;
                }
            };

            // 1. ```json fenced block
            const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
            if (fence?.[1]) {
                const parsed = tryParse(fence[1]);
                if (parsed) return parsed;
            }

            // 2. Try to extract the largest balanced {...} or [...] block.
            // Prefer the matching bracket type that yields valid JSON.
            const candidates: string[] = [];

            const firstObj = text.indexOf('{');
            const lastObj = text.lastIndexOf('}');
            if (firstObj !== -1 && lastObj > firstObj) {
                candidates.push(text.slice(firstObj, lastObj + 1));
            }

            const firstArr = text.indexOf('[');
            const lastArr = text.lastIndexOf(']');
            if (firstArr !== -1 && lastArr > firstArr) {
                candidates.push(text.slice(firstArr, lastArr + 1));
            }

            for (const candidate of candidates) {
                const parsed = tryParse(candidate);
                if (parsed) return parsed;
            }

            // 3. Whole-text last resort
            const whole = tryParse(text);
            if (whole) return whole;

            logger.warn({ preview: text.slice(0, 200) }, 'AIService._extractJson: no parseable JSON found');
            return '{}';
        } catch (error: unknown) {
            logger.error({ error: (error as Error).message }, 'AIService._extractJson failed');
            return '{}';
        }
    }

    private _sanitizeExtracted(
        data: Record<string, unknown>,
        fields: Record<string, string | Record<string, string>>,
    ): Record<string, unknown> | null {
        try {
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
        } catch (error: unknown) {
            logger.error({ error: (error as Error).message }, 'AIService._sanitizeExtracted failed');
            return null;
        }
    }

    private _validateAiContext(data: Record<string, unknown>): AIContext | null {
        try {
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
        } catch (error: unknown) {
            logger.error({ error: (error as Error).message }, 'AIService._validateAiContext failed');
            return null;
        }
    }
}
