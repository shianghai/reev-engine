import pino from 'pino';
import pinoPretty from 'pino-pretty';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pinoCaller = require('pino-caller') as (
    logger: pino.Logger,
    options?: { relativeTo?: string; stackAdjustment?: number },
) => pino.Logger;

const isDev = process.env.NODE_ENV !== 'production';

const pinologger = pino(
    { level: process.env.LOG_LEVEL || 'info' },
    isDev ? pinoPretty({ colorize: true, sync: true }) : pino.destination(1),
);

const logger = pinoCaller(pinologger, {
    relativeTo: process.cwd(),
});

export default logger;
