import axios, { type AxiosInstance } from 'axios';
import * as cheerio from 'cheerio';
import logger from '../utils/logger.js';
import { getCachedJson, setCachedJson } from '../services/ai/cache.js';
import { canonicalizeUrl } from '../entity/identity.js';
import type { CrawlResult, PageMeta, PageCrawlerOptions } from '../types/ai.js';

/** Redis namespace for crawled page content. */
const CRAWL_CACHE_NS = 'crawl:page:';

/**
 * Fetches web pages and extracts clean text content for AI analysis.
 */
export default class PageCrawler {
    private readonly timeout: number;
    private readonly maxContentLength: number;
    private readonly maxTextLength: number;
    private readonly client: AxiosInstance;
    /** Freshness window for cached page content, in seconds. 0 disables the cache. */
    private readonly cacheTtlSeconds: number;

    constructor(options: PageCrawlerOptions = {}) {
        this.timeout = options.timeout ?? 60_000;
        this.maxContentLength = options.maxContentLength ?? 500_000;
        this.maxTextLength = options.maxTextLength ?? 8_000;
        this.cacheTtlSeconds = Math.max(0, Math.round((options.cacheTtlHours ?? 0) * 3600));

        this.client = axios.create({
            timeout: this.timeout,
            maxContentLength: this.maxContentLength,
            headers: {
                'User-Agent': 'ReevEngine/1.0 (Search Aggregator)',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Accept-Language': 'en-US,en;q=0.5',
            },
        });
    }

    /**
     * Fetches a URL and returns the raw HTML.
     *
     * Streams the response and stops accumulating once `maxContentLength`
     * bytes have been read, instead of letting axios throw the
     * "maxContentLength size of X exceeded" error. This lets us handle
     * very large pages (e.g. Wikipedia) gracefully — we just truncate.
     */
    async fetchPage(url: string): Promise<string | null> {
        // Validate URL up front — axios can throw synchronously on garbage input.
        if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
            logger.warn({ url }, 'PageCrawler: Invalid URL, skipping');
            return null;
        }

        const controller = new AbortController();
        const abortTimer = setTimeout(() => controller.abort(), this.timeout);

        let stream: NodeJS.ReadableStream | null = null;

        try {
            const response = await this.client.get<NodeJS.ReadableStream>(url, {
                responseType: 'stream',
                // Disable axios's own size guard; we enforce the cap below.
                maxContentLength: Infinity,
                maxBodyLength: Infinity,
                signal: controller.signal,
            });

            stream = response.data;
            if (!stream || typeof (stream as { on?: unknown }).on !== 'function') {
                logger.warn({ url }, 'PageCrawler: Response has no readable stream');
                return null;
            }

            const chunks: Buffer[] = [];
            let total = 0;
            let truncated = false;
            let streamError: Error | null = null;

            await new Promise<void>((resolve) => {
                let settled = false;
                const settle = () => {
                    if (settled) return;
                    settled = true;
                    resolve();
                };

                const onData = (chunk: Buffer) => {
                    try {
                        if (truncated) return;
                        const remaining = this.maxContentLength - total;
                        if (chunk.length <= remaining) {
                            chunks.push(chunk);
                            total += chunk.length;
                            return;
                        }
                        if (remaining > 0) {
                            chunks.push(chunk.subarray(0, remaining));
                            total += remaining;
                        }
                        truncated = true;
                        // Stop reading; we have enough.
                        try {
                            (stream as unknown as { destroy: () => void }).destroy();
                        } catch (destroyErr) {
                            logger.debug({ url, err: (destroyErr as Error).message }, 'PageCrawler: destroy threw');
                        }
                        settle();
                    } catch (cbErr) {
                        // Never let an exception escape into the event emitter — Node
                        // would treat it as an uncaught exception and crash the process.
                        streamError = cbErr instanceof Error ? cbErr : new Error(String(cbErr));
                        logger.error({ url, err: streamError.message }, 'PageCrawler: data handler error');
                        settle();
                    }
                };

                stream!.on('data', onData);
                stream!.once('end', settle);
                stream!.once('close', settle);
                // Use `.on` (not `.once`) so any follow-up error events after we
                // destroy the stream are still absorbed. An unhandled 'error' event
                // on a stream is treated by Node as an uncaught exception and would
                // crash the worker (exit code 1).
                stream!.on('error', (err: unknown) => {
                    // Normalise the error: stream 'error' can fire with non-Error values
                    // (strings, undefined) and we don't want those to crash later code.
                    streamError = err instanceof Error
                        ? err
                        : new Error(typeof err === 'string' ? err : 'Stream error (no detail)');
                    const code = (err as { code?: string })?.code;
                    // ERR_CANCELED comes from our own AbortController (timeout) or
                    // from destroying the stream after truncation — not a real failure.
                    if (code === 'ERR_CANCELED' || code === 'ABORT_ERR') {
                        logger.debug(
                            { url, code, error: streamError.message },
                            'PageCrawler: stream canceled',
                        );
                    } else {
                        logger.warn(
                            { url, code, error: streamError.message },
                            'PageCrawler: stream error',
                        );
                    }
                    settle();
                });
            });

            if (streamError && chunks.length === 0) {
                // Nothing usable was read — surface as a fetch failure.
                return null;
            }

            if (truncated) {
                logger.debug(
                    { url, bytes: total },
                    'PageCrawler: Response truncated at maxContentLength',
                );
            }

            return Buffer.concat(chunks).toString('utf8');
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            logger.warn({ url, error: message }, 'PageCrawler: Failed to fetch');
            return null;
        } finally {
            clearTimeout(abortTimer);
            // Make sure the underlying stream is always released so we don't leak sockets.
            if (stream) {
                try {
                    (stream as unknown as { destroy?: () => void }).destroy?.();
                } catch {
                    // ignore
                }
            }
        }
    }

    /**
     * Extracts clean readable text content from HTML.
     * Removes scripts, styles, nav, footers, and other non-content elements.
     */
    extractContent(html: string): CrawlResult {
        const emptyMeta: PageMeta = {
            title: null,
            metaDescription: null,
            metaKeywords: null,
            ogTitle: null,
            ogDescription: null,
            ogType: null,
            ogImage: null,
            canonical: null,
        };

        try {
            const $ = cheerio.load(html);

            const meta: PageMeta = {
                title: $('title').first().text().trim() || null,
                metaDescription: $('meta[name="description"]').attr('content') || null,
                metaKeywords: $('meta[name="keywords"]').attr('content') || null,
                ogTitle: $('meta[property="og:title"]').attr('content') || null,
                ogDescription: $('meta[property="og:description"]').attr('content') || null,
                ogType: $('meta[property="og:type"]').attr('content') || null,
                ogImage: $('meta[property="og:image"]').attr('content') || null,
                canonical: $('link[rel="canonical"]').attr('href') || null,
            };

            // Remove non-content elements
            $('script, style, nav, footer, header, aside, iframe, noscript, svg, form').remove();
            $('[role="navigation"], [role="banner"], [role="contentinfo"]').remove();
            $('.nav, .navbar, .footer, .sidebar, .menu, .ad, .advertisement, .cookie-banner').remove();

            // Prefer article/main, fall back to body
            let contentEl = $('article, main, [role="main"]').first();
            if (!contentEl.length) {
                contentEl = $('body');
            }

            let text = contentEl.text()
                .replace(/\s+/g, ' ')
                .replace(/\n{3,}/g, '\n\n')
                .trim();

            if (text.length > this.maxTextLength) {
                text = text.substring(0, this.maxTextLength) + '...';
            }

            return { text, meta };
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            logger.error({ error: message }, 'PageCrawler.extractContent failed');
            return { text: '', meta: emptyMeta };
        }
    }

    /**
     * Fetches a URL and extracts its text content and metadata.
     *
     * Cached in Redis by canonical URL for `cacheTtlHours`.
     *
     * This is the single biggest cost on the ai_enriched path. AI extraction was
     * already cached — but keyed on page *content*, so reproducing a cache hit
     * meant re-downloading the page first. A repeated search therefore re-fetched
     * up to ten pages (each with its own multi-second timeout and MB-scale cap)
     * purely to arrive at an answer Redis already had.
     */
    async crawl(url: string, opts: { bypassCache?: boolean } = {}): Promise<CrawlResult | null> {
        // Canonical form so `?utm_source=…` and a trailing slash do not each get
        // their own cache entry for the same page.
        const cacheKey = this.cacheTtlSeconds > 0 ? (canonicalizeUrl(url) ?? url) : null;

        // `bypassCache` skips the READ only: a refresh exists to get past a stale
        // entry, and the fresh result still replaces it below.
        if (cacheKey && !opts.bypassCache) {
            const hit = await getCachedJson<CrawlResult>(CRAWL_CACHE_NS, cacheKey);
            if (hit) {
                logger.debug({ url }, 'PageCrawler: cache hit');
                return hit;
            }
        }

        try {
            const html = await this.fetchPage(url);
            if (!html) return null;

            try {
                const result = this.extractContent(html);
                // Only successful crawls are cached: a failure is usually
                // transient (403, timeout) and caching it would lock the page out
                // for the whole window.
                if (cacheKey && result) {
                    void setCachedJson(CRAWL_CACHE_NS, cacheKey, result, this.cacheTtlSeconds);
                }
                return result;
            } catch (error: unknown) {
                logger.error({ url, error: (error as Error).message }, 'PageCrawler: Failed to parse content');
                return null;
            }
        } catch (error: unknown) {
            logger.error({ url, error: (error as Error).message }, 'PageCrawler: crawl failed');
            return null;
        }
    }
}
