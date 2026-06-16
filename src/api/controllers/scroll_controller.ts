import type { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { sanitizeSearchQuery } from '../../commons/utils/sanitize.js';
import { MAX_PAGE_SIZE, DEFAULT_PAGE_SIZE } from '../../commons/constants.js';

/**
 * GET /api/search/scroll?q=<query>&cursor=<cursor>&pageSize=<pageSize>
 *
 * Cursor-based (keyset) pagination through persisted search results.
 * Uses MongoDB _id as the cursor — no skip overhead, O(1) paging.
 */
export async function scrollHandler(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
        const { dbService } = req.ctx;

        const query = sanitizeSearchQuery(req.query['q'] as string | undefined);
        if (!query) {
            res.status(400).json({ error: 'Missing required query parameter: q' });
            return;
        }

        const pageSize = Math.min(
            MAX_PAGE_SIZE,
            Math.max(1, parseInt(req.query['pageSize'] as string, 10) || DEFAULT_PAGE_SIZE),
        );

        const cursor = req.query['cursor'] as string | undefined;
        if (cursor && !mongoose.Types.ObjectId.isValid(cursor)) {
            res.status(400).json({ error: 'Invalid cursor value' });
            return;
        }

        const result = await dbService.scrollItems({
            searchPhrase: query,
            cursor,
            pageSize,
        });

        res.json({ query, ...result });
    } catch (error) {
        next(error);
    }
}
