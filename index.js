import 'dotenv/config';
import ReevEngine from './engine/reev_engine.js';
import DBService from './services/db_service.js';
import createApp from './api/server.js';

const PORT = process.env.PORT || 3000;

async function main() {
    // 1. Initialise the database service
    const dbService = new DBService();
    await dbService.init();
    console.log('[startup] DB service initialised');

    // 2. Initialise the reev engine (worker pools)
    const engine = new ReevEngine();
    engine.init();

    // Log engine events
    engine.on('search:started', ({ searchId, query, totalTasks }) => {
        console.log(`[engine] Search started: "${query}" (${totalTasks} tasks) [${searchId}]`);
    });
    engine.on('search:result', ({ searchId, endPointName, apiName }) => {
        console.log(`[engine] Task complete: ${apiName}/${endPointName} [${searchId}]`);
    });
    engine.on('search:error', ({ searchId, endPointName, apiName, error }) => {
        console.error(`[engine] Task error: ${apiName}/${endPointName} [${searchId}]`, error);
    });
    engine.on('search:complete', ({ searchId, query, totalTasks, errors }) => {
        console.log(`[engine] Search complete: "${query}" (${totalTasks} tasks, ${errors.length} errors) [${searchId}]`);
    });

    // 3. Create and start the API server
    const app = createApp({ engine, dbService });

    app.listen(PORT, () => {
        console.log(`[startup] Reev Engine API running on http://localhost:${PORT}`);
        console.log(`[startup] Search endpoint: GET http://localhost:${PORT}/api/search?q=<query>`);
    });

    // Graceful shutdown
    const shutdown = () => {
        console.log('\n[shutdown] Shutting down...');
        engine.shutdown();
        process.exit(0);
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
}

main().catch((err) => {
    console.error('[startup] Fatal error:', err);
    process.exit(1);
});
