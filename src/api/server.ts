import express, { type Application } from 'express';
import searchRouter from './routes/search.js';
import adminRouter from './routes/admin.js';
import { contextMiddleware, type AppContext } from './middleware/context.js';
import ConnectionManager from '../commons/services/connection_manager.js';
import logger from '../commons/utils/logger.js';

export type { AppContext };

/**
 * Creates and configures the Express application.
 */
export default function createApp(ctx: AppContext): Application {
    const app = express();

    // Middleware
    app.use(express.json({ limit: '2mb' }));

    // Request logging
    app.use((req, _res, next) => {
        logger.info({ method: req.method, url: req.url }, 'Incoming request');
        next();
    });

    app.use(contextMiddleware(ctx));

    // Health check
    app.get('/health', (_req, res) => {
        logger.info('Health check hit');
        const connMgr = ConnectionManager.getInstance();
        const status = connMgr.isMongoReady && connMgr.isRedisReady ? 'ok' : 'degraded';
        res.status(status === 'ok' ? 200 : 503).json({
            status,
            uptime: process.uptime(),
            mongo: connMgr.isMongoReady,
            redis: connMgr.isRedisReady,
            
        });
    });

    // API routes
    app.use('/api', searchRouter);
    app.use('/api/admin', adminRouter);

    // 404 handler
    app.use((_req, res) => {
        res.status(404).json({ error: 'Not found' });
    });

    // Error handler
    app.use((err: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
        logger.error({ err }, 'API Error');
        res.status(err.status || 500).json({
            error: err.message || 'Internal server error',
        });
    });

    return app;
}
