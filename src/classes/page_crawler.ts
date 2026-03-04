import axios, { type AxiosInstance } from 'axios';
import * as cheerio from 'cheerio';
import logger from '../utils/logger.js';
import type { CrawlResult, PageMeta, PageCrawlerOptions } from '../types/ai.js';

/**
 * Fetches web pages and extracts clean text content for AI analysis.
 */
export default class PageCrawler {
    private readonly timeout: number;
    private readonly maxContentLength: number;
    private readonly maxTextLength: number;
    private readonly client: AxiosInstance;

    constructor(options: PageCrawlerOptions = {}) {
        this.timeout = options.timeout ?? 10_000;
        this.maxContentLength = options.maxContentLength ?? 500_000;
        this.maxTextLength = options.maxTextLength ?? 8_000;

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

    /** Fetches a URL and returns the raw HTML. */
    async fetchPage(url: string): Promise<string | null> {
        try {
            const response = await this.client.get<string>(url);
            return typeof response.data === 'string' ? response.data : null;
        } catch (error: unknown) {
            logger.warn({ url, error: (error as Error).message }, 'PageCrawler: Failed to fetch');
            return null;
        }
    }

    /**
     * Extracts clean readable text content from HTML.
     * Removes scripts, styles, nav, footers, and other non-content elements.
     */
    extractContent(html: string): CrawlResult {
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
    }

    /**
     * Fetches a URL and extracts its text content and metadata.
     */
    async crawl(url: string): Promise<CrawlResult | null> {
        const html = await this.fetchPage(url);
        if (!html) return null;

        try {
            return this.extractContent(html);
        } catch (error: unknown) {
            logger.error({ url, error: (error as Error).message }, 'PageCrawler: Failed to parse content');
            return null;
        }
    }
}
