import axios from 'axios';
import * as cheerio from 'cheerio';

/**
 * @class PageCrawler - Fetches web pages and extracts clean text content for AI analysis.
 */
export default class PageCrawler {
    constructor(options = {}) {
        this.timeout = options.timeout || 10000;
        this.maxContentLength = options.maxContentLength || 500000; // 500KB
        this.maxTextLength = options.maxTextLength || 8000; // chars sent to AI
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
     * @param {string} url - The URL to fetch.
     * @returns {Promise<string|null>} The HTML content, or null on failure.
     */
    async fetchPage(url) {
        try {
            const response = await this.client.get(url);
            if (typeof response.data === 'string') {
                return response.data;
            }
            return null;
        } catch (error) {
            console.error(`PageCrawler: Failed to fetch ${url}: ${error.message}`);
            return null;
        }
    }

    /**
     * Extracts clean, readable text content from HTML.
     * Removes scripts, styles, nav, footers, and other non-content elements.
     * @param {string} html - The raw HTML string.
     * @returns {{ text: string, meta: Object }} Extracted text and metadata.
     */
    extractContent(html) {
        const $ = cheerio.load(html);

        // Extract metadata before stripping tags
        const meta = {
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

        // Extract main content (prefer article/main, fall back to body)
        let contentEl = $('article, main, [role="main"]').first();
        if (!contentEl.length) {
            contentEl = $('body');
        }

        // Get text, collapse whitespace
        let text = contentEl.text()
            .replace(/\s+/g, ' ')
            .replace(/\n{3,}/g, '\n\n')
            .trim();

        // Truncate to max length
        if (text.length > this.maxTextLength) {
            text = text.substring(0, this.maxTextLength) + '...';
        }

        return { text, meta };
    }

    /**
     * Fetches a URL and extracts its text content and metadata.
     * @param {string} url - The URL to crawl.
     * @returns {Promise<{ text: string, meta: Object } | null>} Extracted content or null on failure.
     */
    async crawl(url) {
        const html = await this.fetchPage(url);
        if (!html) return null;

        try {
            return this.extractContent(html);
        } catch (error) {
            console.error(`PageCrawler: Failed to parse content from ${url}: ${error.message}`);
            return null;
        }
    }
}
