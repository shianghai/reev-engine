import BaseApi from '../../classes/base_api.js'
import PageCrawler from '../../classes/page_crawler.js'
import AIService from '../../services/ai_service.js'


//TODO: the google api response contains more fields [eg: events].. Add them to the shema
class Google extends BaseApi{
    constructor(apiKey, baseUrl, query){
        super(baseUrl)
        this.apiKey = apiKey;
        this.baseUrl = baseUrl;
        this.query = query;
        this.pageCrawler = new PageCrawler();
        this.aiService = new AIService();
    }

    async searchGoogle(page){
        const url = `/customsearch/v1?c2coff=1&cx=301080e09cd8a4f87&key=${this.apiKey}&exactTerms=${this.query}&start=${page}`;
        const response = await super.makeRequest(url);
        return response;
    }

    /**
     * Crawls a page URL, classifies its content into an entity category using AI,
     * and extracts the schema-specific fields for that category.
     *
     * The returned object merges the original search result with:
     *   - `_classifiedCategory` — the entity category key (e.g. "movie", "person")
     *   - `_extractedData`      — field values matching that category's schema
     *   - `_aiContext`           — lightweight AI analysis (summary, sentiment, etc.)
     *
     * @param {Object} searchResultItem - A single item from Google search results.
     * @returns {Promise<Object>} The original item augmented with classification data.
     */
    async crawlAndAnalysePage(searchResultItem) {
        const url = searchResultItem.link;
        if (!url) return { ...searchResultItem, _classifiedCategory: null, _extractedData: null, _aiContext: null };

        // Crawl the page
        const crawled = await this.pageCrawler.crawl(url);
        if (!crawled) return { ...searchResultItem, _classifiedCategory: null, _extractedData: null, _aiContext: null };

        // Classify + extract via AI
        const result = await this.aiService.classifyAndExtract({
            searchPhrase: this.query,
            pageText: crawled.text,
            pageMeta: crawled.meta,
            searchResult: searchResultItem,
        });

        // Merge crawled metadata with search result for richer data
        const enriched = { ...searchResultItem };

        // Use OG image if the search result didn't have one
        if (!enriched.pagemap?.cse_image && crawled.meta.ogImage) {
            enriched.pagemap = enriched.pagemap || {};
            enriched.pagemap.cse_image = [{ src: crawled.meta.ogImage }];
        }

        enriched._classifiedCategory = result?.category || null;
        enriched._extractedData = result?.extractedData || null;
        enriched._aiContext = result?.aiContext || null;
        return enriched;
    }

    /**
     * Parses a Google search response and enriches each result by crawling the page
     * and analysing it with AI. This is the AI-enriched version of parseGoogleResponse.
     *
     * @param {Object} response - The raw Google API response data.
     * @param {Object[]} schemaMapper - The schema mapper array (unused here but matches the parser contract).
     * @returns {Promise<Object>} Parsed response with AI-enriched results.
     */
    async parseGoogleResponseWithCrawl(response) {
        const items = response.items || [];

        // Crawl and analyse pages concurrently (max 5 at a time)
        const enrichedResults = await this._batchCrawl(items, 5);

        return {
            results: enrichedResults,
            currentPage: this.getCurrentPage(response),
            totalPages: this.getTotalPages(response),
        };
    }

    /**
     * Crawls and analyses multiple items with a concurrency limit.
     * @param {Object[]} items - Array of Google search result items.
     * @param {number} concurrency - Max number of concurrent crawls.
     * @returns {Promise<Object[]>} Array of enriched items.
     */
    async _batchCrawl(items, concurrency = 5) {
        const results = [];
        for (let i = 0; i < items.length; i += concurrency) {
            const batch = items.slice(i, i + concurrency);
            const enriched = await Promise.all(
                batch.map(item => this.crawlAndAnalysePage(item))
            );
            results.push(...enriched);
        }
        return results;
    }

    parseGoogleResponse(response){
        return {
            results: response.items,
            currentPage: this.getCurrentPage(response),
            totalPages: this.getTotalPages(response)
        }
    }

    handleGoogleError(error){
        switch(error.error.code){
            case 400:
                
                error.error.errors.forEach(element => {
                    switch (element.reason) {
                        case 'badRequest':
                            console.error('\x1b[36m%s\x1b[0m', 'Google Search Json Api restricts search to only 100 records');
                            
                            process.exit(1);
                    }
                    console.error(`Google Api Error: `, element);
                    
                });
        }
    }

    getTotalPages(response){
        return response.queries.request[0].totalResults;
    }

    getCurrentPage(response){
        return response.queries.request[0].startIndex;
    }

    getNextPage(response){
        return response.queries.nextPage[0].startIndex;
    }

}

export default Google;

//TODO: Turn on duplicate content filtering in the api url
