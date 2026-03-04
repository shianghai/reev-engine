import axios from 'axios';
import 'dotenv/config';
import { getCategoryList, getCategoryFields, getCategoryKeys } from '../schemas/schema_registry.js';

/**
 * @class AIService - MCP-style AI service that analyses crawled page content,
 * classifies it into an entity category, and extracts schema-specific fields.
 *
 * Uses an OpenAI-compatible chat completions API (works with OpenAI, Azure OpenAI,
 * Anthropic via proxy, Ollama, LM Studio, or any compatible endpoint).
 *
 * Required env vars:
 *   AI_API_KEY  - API key for the AI provider
 *   AI_BASE_URL - (optional) Base URL, defaults to OpenAI
 *   AI_MODEL    - (optional) Model name, defaults to gpt-4o-mini
 */
export default class AIService {
    constructor(options = {}) {
        this.apiKey = options.apiKey || process.env.AI_API_KEY;
        this.baseUrl = options.baseUrl || process.env.AI_BASE_URL || 'https://api.openai.com/v1';
        this.model = options.model || process.env.AI_MODEL || 'gpt-4o-mini';
        this.timeout = options.timeout || 30000;

        if (!this.apiKey) {
            console.warn('AIService: No AI_API_KEY provided. AI analysis will be skipped.');
        }

        this.client = axios.create({
            baseURL: this.baseUrl,
            timeout: this.timeout,
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${this.apiKey}`,
            },
        });

        // Cache the category list so we don't rebuild it on every call
        this._categoryList = getCategoryList();
        this._categoryKeys = getCategoryKeys();
    }

    /**
     * Returns true if the service is configured with an API key.
     */
    get isConfigured() {
        return !!this.apiKey;
    }

    // ─────────────────────────────────────────────────────────────────────────
    // PUBLIC: classifyAndExtract  (replaces the old analysePageContent flow)
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Two-step AI pipeline:
     *   1. Classify the page content into one of the registered entity categories
     *      (movie, person, product, …).
     *   2. Extract the concrete schema fields for that category from the page.
     *
     * @param {Object}  params
     * @param {string}  params.searchPhrase  - The original search query.
     * @param {string}  params.pageText      - Extracted text content from the page.
     * @param {Object}  params.pageMeta      - Metadata extracted from the page (title, og tags, etc.).
     * @param {Object}  params.searchResult  - The original Google search result item.
     * @returns {Promise<{ category: string, extractedData: Object|null, aiContext: Object|null } | null>}
     */
    async classifyAndExtract({ searchPhrase, pageText, pageMeta, searchResult }) {
        if (!this.isConfigured) return null;
        if (!pageText || pageText.trim().length < 50) return null;

        try {
            // ── Step 1: classify ─────────────────────────────────────────────
            const category = await this._classifyContent({
                searchPhrase,
                pageText,
                pageMeta,
                searchResult,
            });

            // ── Step 2: extract fields for that category ─────────────────────
            const fields = getCategoryFields(category);
            if (!fields) {
                // Unknown category – fall back to basic analysis only
                return { category: 'google', extractedData: null, aiContext: null };
            }

            const { extractedData, aiContext } = await this._extractFields({
                category,
                fields,
                searchPhrase,
                pageText,
                pageMeta,
                searchResult,
            });

            return { category, extractedData, aiContext };
        } catch (error) {
            console.error(`AIService.classifyAndExtract failed: ${error.message}`);
            return null;
        }
    }

    // ─────────────────────────────────────────────────────────────────────────
    // PRIVATE: Step 1 – Classify
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Ask the AI which entity category the page belongs to.
     * @returns {Promise<string>} A valid category key (falls back to 'google').
     */
    async _classifyContent({ searchPhrase, pageText, pageMeta, searchResult }) {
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

        const userPrompt = `Search query: "${searchPhrase}"
Page title: ${pageMeta?.title || searchResult?.title || 'Unknown'}
Page URL: ${searchResult?.link || 'Unknown'}
Meta description: ${pageMeta?.metaDescription || searchResult?.snippet || 'None'}

--- Page Content (first 3000 chars) ---
${(pageText || '').slice(0, 3000)}
--- End ---

Classify this page into the best entity category.`;

        const response = await this._chatCompletion(systemPrompt, userPrompt, {
            temperature: 0.05,
            max_tokens: 60,
        });

        if (!response) return 'google';

        const parsed = JSON.parse(response);
        const key = (parsed.category || '').toLowerCase().trim();
        return this._categoryKeys.includes(key) ? key : 'google';
    }

    // ─────────────────────────────────────────────────────────────────────────
    // PRIVATE: Step 2 – Extract schema fields
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Given a classified category, extract the concrete field values from the
     * page content plus a lightweight AI context object.
     *
     * @returns {Promise<{ extractedData: Object, aiContext: Object }>}
     */
    async _extractFields({ category, fields, searchPhrase, pageText, pageMeta, searchResult }) {
        const fieldsStr = JSON.stringify(fields, null, 2);

        const systemPrompt = `You are a data extraction engine for a search aggregator called Reev Engine.
You have classified a web page as belonging to the "${category}" entity category.

Your job is to extract as many of the following schema fields as possible from the page content and search result metadata.

Schema fields for "${category}":
${fieldsStr}

Rules:
- Extract values from the page text, metadata, and search result info.
- For fields you cannot determine, set them to null.
- For array fields, provide arrays (empty array [] if no data).
- For nested object fields, provide the nested object structure.
- String fields should contain clean text values.
- Number fields should contain numeric values (not strings).
- Boolean fields should be true or false.
- Also produce a brief AI context analysis alongside the extracted data.
- Respond with valid JSON only — no markdown, no explanation.

Response format:
{
  "data": { <extracted schema fields> },
  "ai_context": {
    "ai_summary": "2-3 sentence summary of the page content as it relates to the search query",
    "ai_keywords": ["keyword1", "keyword2", ...],
    "ai_sentiment": "positive|negative|neutral|mixed",
    "ai_relevance_score": 0.0-1.0,
    "ai_content_quality": "high|medium|low",
    "ai_language": "ISO 639-1 code"
  }
}`;

        const userPrompt = `Search query: "${searchPhrase}"
Page title: ${pageMeta?.title || searchResult?.title || 'Unknown'}
Page URL: ${searchResult?.link || 'Unknown'}
Meta description: ${pageMeta?.metaDescription || searchResult?.snippet || 'None'}
OG type: ${pageMeta?.ogType || 'Unknown'}
OG image: ${pageMeta?.ogImage || 'None'}

--- Page Content ---
${pageText}
--- End of Content ---

Extract the "${category}" schema fields and AI context from this page.`;

        const response = await this._chatCompletion(systemPrompt, userPrompt, {
            temperature: 0.1,
            max_tokens: 2000,
        });

        if (!response) return { extractedData: null, aiContext: null };

        const parsed = JSON.parse(response);

        return {
            extractedData: this._sanitizeExtracted(parsed.data || {}, fields),
            aiContext: this._validateAiContext(parsed.ai_context || {}),
        };
    }

    // ─────────────────────────────────────────────────────────────────────────
    // LEGACY: analysePageContent (kept for backward compatibility)
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * @deprecated Use classifyAndExtract() instead.
     */
    async analysePageContent({ searchPhrase, pageText, pageMeta, searchResult }) {
        if (!this.isConfigured) return null;
        if (!pageText || pageText.trim().length < 50) return null;

        const systemPrompt = `You are a content analysis engine for a search aggregator called Reev Engine. 
Your job is to analyse crawled web page content and extract structured context about how the page relates to a search query.

You MUST respond with valid JSON only — no markdown, no explanation, no wrapping.

The JSON object must have these exact fields:
{
  "ai_summary": "A concise 2-3 sentence summary of the page content as it relates to the search query",
  "ai_category": "One of: article, product, video, social_media, news, blog, documentation, forum, wiki, academic, recipe, event, directory, other",
  "ai_keywords": ["array", "of", "5-10", "relevant", "keywords"],
  "ai_sentiment": "One of: positive, negative, neutral, mixed",
  "ai_relevance_score": 0.0 to 1.0 (how relevant the page is to the search query),
  "ai_content_quality": "One of: high, medium, low",
  "ai_language": "ISO 639-1 language code (e.g. en, es, fr)",
  "ai_entities": ["array", "of", "key", "named", "entities", "mentioned"],
  "ai_topics": ["array", "of", "main", "topics", "covered"]
}`;

        const userPrompt = `Search query: "${searchPhrase}"

Page title: ${pageMeta?.title || searchResult?.title || 'Unknown'}
Page URL: ${searchResult?.link || 'Unknown'}
Meta description: ${pageMeta?.metaDescription || searchResult?.snippet || 'None'}
OG type: ${pageMeta?.ogType || 'Unknown'}

--- Page Content ---
${pageText}
--- End of Content ---

Analyse this page content and return the structured JSON object.`;

        try {
            const content = await this._chatCompletion(systemPrompt, userPrompt, {
                temperature: 0.1,
                max_tokens: 800,
            });
            if (!content) return null;

            const parsed = JSON.parse(content);
            return this._validateAndNormalize(parsed);
        } catch (error) {
            console.error(`AIService: Analysis failed: ${error.message}`);
            return null;
        }
    }

    // ─────────────────────────────────────────────────────────────────────────
    // HELPERS
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Low-level chat completion call. Shared by all public methods.
     * @returns {Promise<string|null>} Raw content string from the model.
     */
    async _chatCompletion(systemPrompt, userPrompt, { temperature = 0.1, max_tokens = 800 } = {}) {
        try {
            const response = await this.client.post('/chat/completions', {
                model: this.model,
                messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: userPrompt },
                ],
                temperature,
                max_tokens,
                response_format: { type: 'json_object' },
            });

            return response.data?.choices?.[0]?.message?.content || null;
        } catch (error) {
            console.error(`AIService._chatCompletion failed: ${error.message}`);
            return null;
        }
    }

    /**
     * Sanitise AI-extracted data against expected schema fields.
     * Strips unknown keys and ensures arrays stay arrays, etc.
     */
    _sanitizeExtracted(data, fields) {
        if (!data || typeof data !== 'object') return null;

        const sanitized = {};
        for (const [key, expectedType] of Object.entries(fields)) {
            if (!(key in data) || data[key] === undefined) {
                sanitized[key] = null;
                continue;
            }
            const val = data[key];

            // Nested object (e.g. social_media, nutrition)
            if (typeof expectedType === 'object' && expectedType !== null && !Array.isArray(expectedType)) {
                sanitized[key] = typeof val === 'object' && val !== null ? val : null;
                continue;
            }

            // Array types (Mongoose instance = "Array")
            if (expectedType === 'Array') {
                sanitized[key] = Array.isArray(val) ? val : (val != null ? [val] : []);
                continue;
            }

            // Primitive types
            sanitized[key] = val;
        }

        return sanitized;
    }

    /**
     * Validates and normalises the lightweight AI context.
     */
    _validateAiContext(data) {
        if (!data || typeof data !== 'object') return null;

        const validSentiments = ['positive', 'negative', 'neutral', 'mixed'];
        const validQualities = ['high', 'medium', 'low'];

        return {
            ai_summary: typeof data.ai_summary === 'string' ? data.ai_summary.slice(0, 500) : null,
            ai_keywords: Array.isArray(data.ai_keywords) ? data.ai_keywords.slice(0, 10).map(String) : [],
            ai_sentiment: validSentiments.includes(data.ai_sentiment) ? data.ai_sentiment : 'neutral',
            ai_relevance_score: typeof data.ai_relevance_score === 'number'
                ? Math.max(0, Math.min(1, data.ai_relevance_score)) : null,
            ai_content_quality: validQualities.includes(data.ai_content_quality) ? data.ai_content_quality : 'medium',
            ai_language: typeof data.ai_language === 'string' ? data.ai_language.slice(0, 5) : null,
        };
    }

    /**
     * @deprecated Use _validateAiContext instead.
     * Validates legacy analysePageContent response format.
     */
    _validateAndNormalize(data) {
        const validCategories = [
            'article', 'product', 'video', 'social_media', 'news', 'blog',
            'documentation', 'forum', 'wiki', 'academic', 'recipe', 'event',
            'directory', 'other',
        ];
        const validSentiments = ['positive', 'negative', 'neutral', 'mixed'];
        const validQualities = ['high', 'medium', 'low'];

        return {
            ai_summary: typeof data.ai_summary === 'string' ? data.ai_summary.slice(0, 500) : null,
            ai_category: validCategories.includes(data.ai_category) ? data.ai_category : 'other',
            ai_keywords: Array.isArray(data.ai_keywords) ? data.ai_keywords.slice(0, 10).map(String) : [],
            ai_sentiment: validSentiments.includes(data.ai_sentiment) ? data.ai_sentiment : 'neutral',
            ai_relevance_score: typeof data.ai_relevance_score === 'number'
                ? Math.max(0, Math.min(1, data.ai_relevance_score)) : null,
            ai_content_quality: validQualities.includes(data.ai_content_quality) ? data.ai_content_quality : 'medium',
            ai_language: typeof data.ai_language === 'string' ? data.ai_language.slice(0, 5) : null,
            ai_entities: Array.isArray(data.ai_entities) ? data.ai_entities.slice(0, 15).map(String) : [],
            ai_topics: Array.isArray(data.ai_topics) ? data.ai_topics.slice(0, 10).map(String) : [],
        };
    }
}
