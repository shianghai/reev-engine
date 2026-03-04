import express from 'express';
import searchRouter from './routes/search.js';

/**
 * Creates and configures the Express application.
 * @param {Object} deps - Injected dependencies.
 * @param {import('../engine/reev_engine.js').default} deps.engine - The ReevEngine instance.
 * @param {import('../services/db_service.js').default} deps.dbService - The DBService instance.
 * @returns {express.Application}
 */
export default function createApp({ engine, dbService }) {
    const app = express();

    // Middleware
    app.use(express.json());

    // Make engine and dbService available to route handlers
    app.set('engine', engine);
    app.set('dbService', dbService);

    // Health check
    app.get('/health', (req, res) => {
        res.json({ status: 'ok', uptime: process.uptime() });
    });

    // API routes
    app.use('/api', searchRouter);

    // 404 handler
    app.use((req, res) => {
        res.status(404).json({ error: 'Not found' });
    });

    // Error handler
    app.use((err, req, res, next) => {
        console.error('[API Error]', err);
        res.status(err.status || 500).json({
            error: err.message || 'Internal server error',
        });
    });

    return app;
}
