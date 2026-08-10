import { Router } from 'express';
import { searchHandler } from '../controllers/search_controller.js';
import { scrollHandler } from '../controllers/scroll_controller.js';
import { streamHandler } from '../controllers/stream_controller.js';
import { directSearchHandler } from '../controllers/direct_search_controller.js';
import { listCategoriesHandler } from '../controllers/categories_controller.js';

const router = Router();

/**
 * GET /api/categories?inferenced=<true|false>
 * Every category this service covers, grouped by domain, with the
 * subcategories recognised under each one.
 */
router.get('/categories', listCategoriesHandler);

/**
 * GET /api/search?q=<query>&page=<page>&pageSize=<pageSize>
 */
router.get('/search', searchHandler);

/**
 * GET /api/search/scroll?q=<query>&cursor=<cursor>&pageSize=<pageSize>
 * Cursor-based (keyset) pagination through persisted results.
 */
router.get('/search/scroll', scrollHandler);

/**
 * GET /api/search/stream?q=<query>
 * SSE endpoint — streams results in real time as pages arrive.
 */
router.get('/search/stream', streamHandler);

/**
 * GET /api/search/direct?q=<query>&page=<page>&pageSize=<pageSize>
 * Publishes a search task to the consumer,
 * Consumes the results from the consumer and returns them to the client.
 */
router.get('/search/direct', directSearchHandler);
    


export default router;
