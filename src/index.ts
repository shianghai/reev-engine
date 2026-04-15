import 'dotenv/config';
import { config } from './config.js';
import ReevEngine from './engine/reev_engine.js';
import DBService from './services/db_service.js';
import ConnectionManager from './services/connection_manager.js';
import { PluginWatcher } from './plugins/plugin_watcher.js';
import createApp from './api/server.js';
import logger from './utils/logger.js';
import type {
    SearchStartedEvent,
    SearchResultEvent,
    SearchErrorEvent,
    SearchCompleteEvent,
} from './types/engine.js';

const PORT = config.PORT;

async function main(): Promise<void> {
    // 1. Initialise shared connections (MongoDB + Redis)
    const connMgr = ConnectionManager.getInstance();
    await connMgr.init();
    logger.info('Connection manager initialised');

    // 2. Initialise the database service (uses ConnectionManager internally)
    const dbService = new DBService();
    await dbService.init();
    logger.info('DB service initialised');

    // 3. Initialise the reev engine (loads plugins + creates worker pools)
    const engine = new ReevEngine();
    await engine.init();

    // Log engine events
    engine.on('search:started', ({ searchId, query, totalTasks }: SearchStartedEvent) => {
        logger.info({ searchId, query, totalTasks }, 'Search started');
    });
    engine.on('search:result', ({ searchId, endPointName, apiName }: SearchResultEvent) => {
        logger.info({ searchId, endPointName, apiName }, 'Task complete');
    });
    engine.on('search:error', ({ searchId, endPointName, apiName, error }: SearchErrorEvent) => {
        logger.error({ searchId, endPointName, apiName, error }, 'Task error');
    });
    engine.on('search:complete', ({ searchId, query, totalTasks, errors }: SearchCompleteEvent) => {
        logger.info({ searchId, query, totalTasks, errorCount: errors.length }, 'Search complete');
    });

    // 4. Start plugin hot-reload watcher
    let pluginWatcher: PluginWatcher | null = null;
    if (config.PLUGINS_HOT_RELOAD) {
        pluginWatcher = new PluginWatcher(config.PLUGINS_DIR, () => engine.reloadPlugins());
        pluginWatcher.start();
    }

    // 5. Create and start the API server
    const app = createApp({ engine, dbService });

    const server = app.listen(PORT, () => {
        logger.info({ port: PORT }, `Reev Engine API running on http://localhost:${PORT}`);
        logger.info(`Search endpoint: GET http://localhost:${PORT}/api/search?q=<query>`);
    });

    // Graceful shutdown
    const shutdown = async (): Promise<void> => {
        logger.info('Shutting down...');
        server.close(); // stop accepting new connections
        if (pluginWatcher) await pluginWatcher.stop();
        engine.shutdown();
        await connMgr.shutdown();
        process.exit(0);
    };

    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
}

main().catch((err: unknown) => {
    logger.fatal({ err }, 'Fatal error during startup');
    process.exit(1);
});
