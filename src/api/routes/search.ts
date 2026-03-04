import { Router } from 'express';
import { searchHandler } from '../controllers/search_controller.js';

const router = Router();

/**
 * GET /api/search?q=<query>&page=<page>&pageSize=<pageSize>
 */
router.get('/search', searchHandler);

export default router;
