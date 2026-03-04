import { Router } from 'express';
import { searchHandler } from '../controllers/search_controller.js';

const router = Router();

/**
 * GET /api/search?q=<query>
 *
 * Triggers the reev engine to search for the query across all categories and APIs,
 * waits briefly for results to be saved to the database, then fetches and returns them.
 */
router.get('/search', searchHandler);

export default router;
