import type { Request, Response, NextFunction } from 'express';
import type DBService from '../../commons/services/db_service.js';
import type { SearchPublisher } from '../publisher/search_publisher.js';
import type { SearchEventBus } from '../../commons/services/search_event_bus.js';

/**
 * Typed application context available on every request.
 *
 * Replaces the untyped `app.set('engine', ...)` / `req.app.get('engine')`
 * pattern with a compile-time-safe `req.ctx` property.
 */
export interface AppContext {
    dbService: DBService;
    searchPublisher: SearchPublisher;
    eventBus: SearchEventBus;
}

/**
 * Augment the Express Request interface so `req.ctx` is recognized
 * throughout all controllers without manual casting.
 */
declare global {
    namespace Express {
        interface Request {
            ctx: AppContext;
        }
    }
}

/**
 * Express middleware that attaches the typed AppContext to every request.
 *
 * Usage:
 * ```ts
 * app.use(contextMiddleware({ engine, dbService }));
 * ```
 */
export function contextMiddleware(ctx: AppContext) {
    return (_req: Request, _res: Response, next: NextFunction): void => {
        _req.ctx = ctx;
        next();
    };
}
