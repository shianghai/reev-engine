/**
 * Worker bootstrap — registers tsx so that `.ts` files can be imported
 * by vanilla `node:worker_threads` Workers on Node 20.x.
 *
 * Usage in WorkerPool:
 *   new Worker(bootstrapPath, { workerData: { workerPath } })
 *
 * The Worker receives `workerData.workerPath` and dynamically imports it.
 */
import { register } from 'tsx/esm/api';
import { pathToFileURL } from 'node:url';
import { workerData } from 'node:worker_threads';

// Register tsx as the ESM loader so .ts imports are transpiled on the fly.
register();

// Safety net: stray errors inside the worker should be logged, not silently
// kill the thread with exit code 1 (which then triggers a respawn in WorkerPool).
// Note: in Node 20+ the default for --unhandled-rejections is 'throw', meaning an
// unhandled rejection becomes a fatal uncaughtException even with a listener
// attached. The launch config / NODE_OPTIONS sets --unhandled-rejections=warn so
// these handlers can actually keep the worker alive.
process.on('unhandledRejection', (reason) => {
    console.error('[worker] unhandledRejection:', reason);
});
process.on('uncaughtException', (err) => {
    console.error('[worker] uncaughtException:', err);
});

// Dynamically import the real worker file passed via workerData.
const target = workerData?.workerPath;
if (!target) {
    throw new Error('worker_bootstrap: missing workerData.workerPath');
}
await import(pathToFileURL(target).href);
