import 'dotenv/config';
import { config } from '../commons/config.js';
import DBService from '../commons/services/db_service.js';
import ConnectionManager from '../commons/services/connection_manager.js';
import RabbitMQService from '../commons/services/rabbitmq_service.js';
import { SearchEventBus } from '../commons/services/search_event_bus.js';
import { SearchPublisher } from './publisher/search_publisher.js';
import { initAdmin } from './controllers/admin_controller.js';
import createApp from './server.js';
import logger from '../commons/utils/logger.js';

const PORT = config.PORT;

async function main(): Promise<void> {
    // 1. Shared connections (MongoDB + Redis).
    const connMgr = ConnectionManager.getInstance();
    await connMgr.init();
    logger.info('API: connection manager initialised');

    // 2. DB service (queries persisted results).
    const dbService = new DBService();
    await dbService.init();
    logger.info('API: DB service initialised');

    // 3. RabbitMQ (used by the publisher).
    const rabbit = RabbitMQService.getInstance();
    await rabbit.init();

    // 4. Cross-process event bus (RabbitMQ direct exchange).
    const eventBus = new SearchEventBus();
    await eventBus.init();

    // 5. HTTP app.
    const searchPublisher = new SearchPublisher(rabbit);
    const app = createApp({ dbService, searchPublisher, eventBus });

    const server = app.listen(PORT, () => {
        logger.info({ port: PORT }, `Reev Engine API running on http://localhost:${PORT}`);
    });

    // 6. Warm up the admin portal's items store (Mongo/sample fallback).
    void initAdmin();

    const shutdown = async (): Promise<void> => {
        logger.info('API: shutting down...');
        server.close();
        await rabbit.shutdown();
        await connMgr.shutdown();
        process.exit(0);
    };

    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
}

process.on('unhandledRejection', (reason) => {
    logger.error({ reason }, 'API: unhandled promise rejection');
});
process.on('uncaughtException', (err) => {
    logger.error({ err }, 'API: uncaught exception');
});

main().catch((err: unknown) => {
    logger.fatal({ err }, 'API: fatal error during startup');
    process.exit(1);
});
