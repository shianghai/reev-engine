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

// Dynamically import the real worker file passed via workerData.
const target = workerData?.workerPath;
if (!target) {
    throw new Error('worker_bootstrap: missing workerData.workerPath');
}
await import(pathToFileURL(target).href);
