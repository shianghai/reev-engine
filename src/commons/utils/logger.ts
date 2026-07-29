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
    {
        level: process.env.LOG_LEVEL || 'info',
        // Serialise Error objects under BOTH `err` and `error` keys. Without a
        // serializer, an Error logged under a non-`err` key renders as `{}`
        // (message/stack are non-enumerable), silently swallowing the failure.
        serializers: {
            err: pino.stdSerializers.err,
            error: pino.stdSerializers.err,
        },
    },
    isDev ? pinoPretty({ colorize: true, sync: true }) : pino.destination(1),
);

const logger = pinoCaller(pinologger, {
    relativeTo: process.cwd(),
});

export default logger;
