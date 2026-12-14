import { z } from 'zod';
import { anthropic, AI_MODEL, AI_MAX_TOKENS } from './client.js';
import { TokenBucket } from '../../utils/rate_limiter.js';
import { config } from '../../config.js';
import logger from '../../utils/logger.js';
import { getCachedExtraction, setCachedExtraction } from './cache.js';
import { aiBreakerOpen, tripAiBreakerIfFatal } from './breaker.js';

// ─── Rate Limiter ────────────────────────────────────────────────────────────

const rateLimiter = new TokenBucket(
    config.AI_RATE_LIMIT_BURST,
    config.AI_RATE_LIMIT_REFILL_RATE,
);

// ─── Types ───────────────────────────────────────────────────────────────────

export interface ExtractionOptions<T extends z.ZodTypeAny = z.ZodAny> {
    /** Plain-English description of what to extract and the expected JSON shape. */
    instruction: string;
    /** Raw content to extract from (HTML, text, snippets). */
    content: string;
    /** Optional Zod schema for validation. If omitted, raw parsed JSON is returned. */
    schema?: T;
    /** Max retries on validation failure (default: 2). */
    maxRetries?: number;
    /** Temperature override — lower = more deterministic (default: 0.1). */
    /** Max tokens for the response (default: from config). */
    maxTokens?: number;
    /** Whether to cache results in Redis (default: true). */
    cache?: boolean;
}

// ─── Core Extraction ─────────────────────────────────────────────────────────

/**
 * General-purpose structured extraction using Anthropic Claude.
 *
 * - With a `schema`: returns validated, fully-typed data.
 * - Without a `schema`: returns raw parsed JSON (`unknown`).
 *
 * The `instruction` tells the AI *what* to extract — no need to predefine
 * every possible shape in code.
 *
 * JSON output is requested through the system prompt and recovered
 * tolerantly, because assistant prefill is rejected by current models.
 * Retries with Zod error feedback so the model can self-correct.
 *
 * @returns Parsed (and optionally validated) data, or `null` if all retries fail.
 */
/**
 * Recovers a JSON value from a model response that may wrap it in ```json
 * fences or surrounding prose. Throws if nothing parseable is present, so the
 * caller's retry loop can feed the failure back to the model.
 */
function parseJsonLoose(text: string): unknown {
    const trimmed = (text ?? '').trim();
    if (!trimmed) throw new Error('Empty response from AI');

    const candidates: string[] = [trimmed];

    const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence?.[1]) candidates.push(fence[1]);

    for (const [open, close] of [['{', '}'], ['[', ']']] as const) {
        const first = trimmed.indexOf(open);
        const last = trimmed.lastIndexOf(close);
        if (first !== -1 && last > first) candidates.push(trimmed.slice(first, last + 1));
    }

    for (const candidate of candidates) {
        try {
            return JSON.parse(candidate.trim());
        } catch {
            // try the next shape
        }
    }
    throw new Error('AI response contained no parseable JSON');
}

export async function extract<T extends z.ZodTypeAny>(
    opts: ExtractionOptions<T>,
): Promise<z.infer<T> | null> {
    const {
        instruction,
        content,
        schema,
        maxRetries = 2,
        maxTokens = AI_MAX_TOKENS,
        cache = true,
    } = opts;

    // ── Check cache ──────────────────────────────────────────────────────
    if (cache && schema) {
        const cached = await getCachedExtraction(instruction, content, schema);
        if (cached !== undefined) return cached;
    }

    // The provider already rejected our credentials — a cache miss here would
    // otherwise cost three doomed round-trips per item.
    if (aiBreakerOpen()) return null;

    const systemPrompt = [
        'You are a structured data extraction engine.',
        'Extract ONLY what is asked for. Respond with valid JSON and nothing else.',
        'Do NOT wrap your response in markdown code fences.',
        '',
        instruction,
    ].join('\n');

    let lastError: unknown;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            await rateLimiter.acquire();

            const userMessages: Array<{ role: 'user' | 'assistant'; content: string }> = [
                { role: 'user', content },
            ];

            // NOTE: no assistant prefill. Prefilling the last assistant turn with
            // `{` used to force JSON, but current models (Opus 5, Sonnet 5, the
            // 4.6+ family) reject prefills with a 400 — which would fail every
            // call, exactly the silent-total-failure this endpoint just suffered
            // from a bad base URL. The system prompt asks for JSON instead and
            // `parseJsonLoose` recovers it from any fences or prose.

            // On retry, feed back the validation error so the model can self-correct
            if (attempt > 0 && lastError instanceof z.ZodError) {
                userMessages.push({
                    role: 'user',
                    content: `Your previous response failed validation:\n${lastError.issues.map((e: z.ZodIssue) => `- ${e.path.join('.')}: ${e.message}`).join('\n')}\nFix and respond with valid JSON.`,
                });
            }

            const response = await anthropic.messages.create({
                model: AI_MODEL,
                max_tokens: maxTokens,
                // NOTE: no `temperature`. Sampling parameters are rejected with a
                // 400 on current models; the schema + retry loop is what keeps
                // the output well-formed.
                system: systemPrompt,
                messages: userMessages,
            });

            // Extract text from response
            const textBlock = response.content.find(b => b.type === 'text');
            if (!textBlock || textBlock.type !== 'text') {
                throw new Error('Empty response from AI');
            }

            const parsed = parseJsonLoose(textBlock.text);

            // Validate with Zod if a schema was provided
            if (schema) {
                const validated = schema.parse(parsed);
                logger.debug({ attempt }, 'AI extraction succeeded (validated)');

                // Cache the validated result
                if (cache) {
                    await setCachedExtraction(instruction, content, validated);
                }

                return validated;
            }

            logger.debug({ attempt }, 'AI extraction succeeded (unvalidated)');
            return parsed as z.infer<T>;
        } catch (err) {
            lastError = err;
            // Auth/billing rejections repeat forever — stop retrying and open
            // the breaker so the rest of the batch skips the provider outright.
            if (tripAiBreakerIfFatal(err)) return null;
            logger.warn({ attempt, err: (err as Error).message }, 'AI extraction attempt failed');
        }
    }

    logger.error({ lastError: (lastError as Error)?.message }, 'AI extraction failed after all retries');
    return null;
}
