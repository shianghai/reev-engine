import 'dotenv/config';
import { config } from '../commons/config.js';
import ReevEngine from '../commons/engine/reev_engine.js';
import DBService from '../commons/services/db_service.js';
import ConnectionManager from '../commons/services/connection_manager.js';
import RabbitMQService from '../commons/services/rabbitmq_service.js';
import { SearchEventBus } from '../commons/services/search_event_bus.js';
import { FileWatcher } from '../commons/plugins/file_watcher.js';
import { SearchConsumer } from './search_consumer.js';
import logger from '../commons/utils/logger.js';
import type {
    SearchStartedEvent,
    SearchErrorEvent,
    SearchCompleteEvent,
} from '../commons/types/engine.js';

async function main(): Promise<void> {
    // 1. Shared connections.
    const connMgr = ConnectionManager.getInstance();
    await connMgr.init();
    logger.info('Consumer: connection manager initialised');

    // 2. DB service (workers persist via the shared connection pool).
    const dbService = new DBService();
    await dbService.init();
    logger.info('Consumer: DB service initialised');

    // 3. Engine + plugin worker pools.
    const engine = new ReevEngine();
    await engine.init();

    engine.on('search:started', ({ searchId, query, totalTasks }: SearchStartedEvent) => {
        logger.info({ searchId, query, totalTasks }, 'Consumer: search started');
    });
    // engine.on('search:result', ({ searchId, endPointName, apiName }: SearchResultEvent) => {
    //     logger.info({ searchId, endPointName, apiName }, 'Consumer: received search result');
    // });
    engine.on('search:error', ({ searchId, endPointName, apiName, error }: SearchErrorEvent) => {
        logger.error({ searchId, endPointName, apiName, err: error }, 'Consumer: task error');
    });
    engine.on('search:complete', ({ searchId, query, totalTasks, errors }: SearchCompleteEvent) => {
        logger.info({ searchId, query, totalTasks, errorCount: errors.length }, 'Consumer: search complete');
    });

    // 4. Plugin hot-reload.
    let pluginWatcher: FileWatcher | null = null;
    if (config.PLUGINS_HOT_RELOAD) {
        pluginWatcher = new FileWatcher(config.PLUGINS_DIR, 'plugin.js', () => engine.reloadPlugins());
        pluginWatcher.start();
    }

    // Plugin hot-reload.
    let envFileWatcher: FileWatcher | null = null;
    envFileWatcher = new FileWatcher(process.cwd(), '.env', () => engine.reloadEnv());
    envFileWatcher.start();
    

    // RabbitMQ + event bus.
    const rabbit = RabbitMQService.getInstance();
    await rabbit.init();

    const eventBus = new SearchEventBus();
    await eventBus.init();

    // Start consuming search tasks.
    const searchConsumer = new SearchConsumer(engine, rabbit, eventBus);
    await searchConsumer.start();

    logger.info('Consumer: ready');

    const shutdown = async (): Promise<void> => {
        logger.info('Consumer: shutting down...');
        if (pluginWatcher) await pluginWatcher.stop();
        // Stop pulling new tasks, then ACK everything still in-flight so RabbitMQ
        // does not redeliver (and re-run) those searches on the next startup.
        try {
            await rabbit.cancelConsumers();
            await searchConsumer.stop();
        } catch (err) {
            logger.error({ err }, 'Consumer: error draining in-flight searches during shutdown');
        }
        engine.shutdown();
        await rabbit.shutdown();
        await connMgr.shutdown();
        process.exit(0);
    };

    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
}

process.on('unhandledRejection', (reason) => {
    logger.error({ reason }, 'Consumer: unhandled promise rejection');
});
process.on('uncaughtException', (err) => {
    logger.error({ err }, 'Consumer: uncaught exception');
});

main().catch((err: unknown) => {
    logger.fatal({ err }, 'Consumer: fatal error during startup');
    process.exit(1);
});
