/**
 * @module search_controller
 * Handles the search API endpoint logic:
 * 1. Validates the request
 * 2. Dispatches the search to the ReevEngine
 * 3. Waits a configurable delay for the engine to save results to MongoDB
 * 4. Queries the database for results and returns them
 */

/** Default delay (ms) to wait for the engine to save items before querying the DB */
const DEFAULT_ENGINE_DELAY_MS = 3000;

/**
 * Utility: returns a promise that resolves after the given ms.
 * @param {number} ms
 */
function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * GET /api/search?q=<query>&page=<page>&pageSize=<pageSize>
 *
 * Query params:
 *   q        (required) - Search phrase
 *   page     (optional) - Page number, default 1
 *   pageSize (optional) - Results per page, default 20, max 100
 *
 * Response:
 *   {
 *     searchId: string,
 *     query: string,
 *     totalTasks: number,
 *     results: { items: [...], total, page, pageSize, totalPages }
 *   }
 */
export async function searchHandler(req, res, next) {
    try {
        const engine = req.app.get('engine');
        const dbService = req.app.get('dbService');

        const query = req.query.q;
        if (!query || !query.trim()) {
            return res.status(400).json({ error: 'Missing required query parameter: q' });
        }

        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize, 10) || 20));

        // 1. Dispatch the search to the engine across all categories (non-blocking)
        const { searchId, totalTasks } = await engine.search(query.trim());

        if (totalTasks === 0) {
            return res.json({
                searchId,
                query: query.trim(),
                totalTasks: 0,
                results: { items: [], total: 0, page, pageSize, totalPages: 0 },
            });
        }

        // 2. Wait for the engine to start saving results to the database
        await delay(DEFAULT_ENGINE_DELAY_MS);

        // 3. Query the database for whatever results have been saved so far
        const results = await dbService.searchItems({
            searchPhrase: query.trim(),
            page,
            limit: pageSize,
        });

        // 4. Return the results
        return res.json({
            searchId,
            query: query.trim(),
            totalTasks,
            results,
        });

    } catch (error) {
        next(error);
    }
}
