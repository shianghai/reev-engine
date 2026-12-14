import 'dotenv/config';
import { config } from '../commons/config.js';
import DBService from '../commons/services/db_service.js';
import ConnectionManager from '../commons/services/connection_manager.js';
import RabbitMQService from '../commons/services/rabbitmq_service.js';
import { PluginRegistry } from '../commons/plugins/plugin_registry.js';
import { EntityRefresher } from './entity_refresher.js';
import logger from '../commons/utils/logger.js';

async function main(): Promise<void> {
    // Shared connections, then the entity model (DBService registers it).
    const connMgr = ConnectionManager.getInstance();
    await connMgr.init();
    await new DBService().init();

    // Manifests only: refreshes run in-process, so no worker pools are needed.
    // RabbitMQ is used solely to publish phrase re-search tasks; nothing is consumed.
    const registry = new PluginRegistry(config.PLUGINS_DIR);
    await registry.loadAll();

    const rabbit = RabbitMQService.getInstance();
    await rabbit.init();

    const refresher = new EntityRefresher({ registry, rabbit, redis: connMgr.getRedisClient() });
    await refresher.start();
    logger.info('Refresher: ready');

    const shutdown = async (): Promise<void> => {
        logger.info('Refresher: shutting down...');
        refresher.stop();
        // purge:false — the search queue belongs to the consumer, not to us.
        await rabbit.shutdown({ purge: false });
        await connMgr.shutdown();
        process.exit(0);
    };

    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
}

process.on('unhandledRejection', (reason) => {
    logger.error({ reason }, 'Refresher: unhandled promise rejection');
});
process.on('uncaughtException', (err) => {
    logger.error({ err }, 'Refresher: uncaught exception');
});

main().catch((err: unknown) => {
    logger.fatal({ err }, 'Refresher: fatal error during startup');
    process.exit(1);
});
