import { AsyncResource } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import { Worker } from 'node:worker_threads';
import { fileURLToPath, URL } from 'node:url';
import path from 'node:path';
import logger from '../utils/logger.js';
import { config } from '../config.js';
import { MAX_WORKER_RESPAWNS, WORKER_TASK_TIMEOUT_MS } from '../constants.js';

const kTaskInfo = Symbol('kTaskInfo');
const kStreamInfo = Symbol('kStreamInfo');
const kWorkerFreedEvent = Symbol('kWorkerFreedEvent');

type TaskCallback = (err: Error | null, result: unknown) => void;
type StreamMessageCallback = (data: unknown) => void;

/**
 * Handle returned by `runTask` that allows the caller to send a
 * stop signal to the worker processing the task.
 */
export interface TaskHandle {
    /** Send a stop signal to the worker (or dequeue if still queued). */
    stop(): void;
}

interface WorkerWithTaskInfo extends Worker {
    [kTaskInfo]?: WorkerPoolTaskInfo | null;
    [kStreamInfo]?: StreamingTaskInfo | null;
}

/** Tracks how many times a worker slot has been respawned. */
const kRespawnCount = Symbol('kRespawnCount');
interface RespawnableWorker extends WorkerWithTaskInfo {
    [kRespawnCount]?: number;
}

interface QueueEntry {
    task: unknown;
    callback: TaskCallback;
    stopped: boolean;
}

class WorkerPoolTaskInfo extends AsyncResource {
    private callback: TaskCallback;

    constructor(callback: TaskCallback) {
        super('WorkerPoolTaskInfo');
        this.callback = callback;
    }

    done(err: Error | null, result: unknown): void {
        this.runInAsyncScope(this.callback, null, err, result);
        this.emitDestroy();
    }
}

/**
 * Tracks a streaming task — intermediate messages fire onMessage,
 * the final message fires onComplete.
 */
class StreamingTaskInfo extends AsyncResource {
    private onMessage: StreamMessageCallback;
    private onComplete: TaskCallback;

    constructor(onMessage: StreamMessageCallback, onComplete: TaskCallback) {
        super('StreamingTaskInfo');
        this.onMessage = onMessage;
        this.onComplete = onComplete;
    }

    message(data: unknown): void {
        this.runInAsyncScope(this.onMessage, null, data);
    }

    done(err: Error | null, result: unknown): void {
        this.runInAsyncScope(this.onComplete, null, err, result);
        this.emitDestroy();
    }
}

export default class WorkerPool extends EventEmitter {
    private _numThreads: number;
    private workerFile: string;
    private workers: RespawnableWorker[] = [];
    private freeWorkers: RespawnableWorker[] = [];
    private tasks: QueueEntry[] = [];
    private closed = false;
    private activeTasks = 0;

    constructor(numThreads: number, workerFile: string) {
        super();
        this._numThreads = numThreads;
        this.workerFile = workerFile;

        for (let i = 0; i < this._numThreads; i++) {
            this.addNewWorker();
        }

        this.on(kWorkerFreedEvent, () => {
            // Skip entries that were stopped while queued
            while (this.tasks.length > 0 && this.tasks[0]!.stopped) {
                this.tasks.shift();
            }
            if (this.tasks.length > 0) {
                const entry = this.tasks.shift()!;
                this._dispatchToWorker(entry.task, entry.callback);
            }
        });
    }

    /**
     * Creates a new Worker using the dev bootstrap (.mjs + tsx) or
     * the compiled .js file in production.
     */
    private _createWorker(): RespawnableWorker {
        const isDev = config.NODE_ENV === 'development';

        if (isDev) {
            // tsx remaps import.meta.url to dist/ so we must use process.cwd()
            // to reliably locate the src/ bootstrap and worker files.
            const bootstrapPath = path.resolve(process.cwd(), 'src/classes/worker_bootstrap.mjs');
            // workerFile is relative to src/classes/ (e.g. '../processors/api_processor.ts')
            const workerPath = path.resolve(process.cwd(), 'src/classes', this.workerFile);

            return new Worker(bootstrapPath, {
                workerData: { workerPath },
                stderr: true,
            }) as RespawnableWorker;
        }

        // Production: workers are compiled to .js by `tsc`.
        const jsFile = this.workerFile.replace(/\.ts$/, '.js');
        const workerPath = fileURLToPath(new URL(jsFile, import.meta.url));
        return new Worker(workerPath, { stderr: true }) as RespawnableWorker;
    }

    private addNewWorker(): void {
        const worker = this._createWorker();
        worker[kRespawnCount] = 0;

        this._attachListeners(worker);
        this.workers.push(worker);
        this.freeWorkers.push(worker);
        this.emit(kWorkerFreedEvent);
    }

    /**
     * Attaches message, error, and exit listeners to a worker.
     * Extracted so the same logic is used for fresh and respawned workers.
     */
    private _attachListeners(worker: RespawnableWorker): void {
        worker.removeAllListeners();
        logger.debug({ threadId: worker.threadId }, 'Worker created');

        worker.on('message', (result: unknown) => {
            // ── Streaming task ──
            if (worker[kStreamInfo]) {
                const isFinal = this._isStreamFinalMessage(result);
                if (isFinal) {
                    worker[kStreamInfo].done(null, result);
                    worker[kStreamInfo] = null;
                    this.activeTasks--;
                    this.freeWorkers.push(worker);
                    this.emit(kWorkerFreedEvent);
                } else {
                    worker[kStreamInfo].message(result);
                    return; // Don't free worker — more messages expected
                }
            }
            // ── Regular (one-shot) task ──
            else if (worker[kTaskInfo]) {
                worker[kTaskInfo].done(null, result);
                worker[kTaskInfo] = null;
                this.activeTasks--;
                this.freeWorkers.push(worker);
                this.emit(kWorkerFreedEvent);
            }

            if (this.activeTasks === 0 && this.tasks.length === 0) {
                this.emit('done');
            }
        });

        worker.on('error', (err: Error) => {
            logger.error(
                { threadId: worker.threadId, err: err.message, stack: err.stack },
                'Worker thread error',
            );

            if (worker[kStreamInfo]) {
                worker[kStreamInfo].done(err, null);
                worker[kStreamInfo] = null;
                this.activeTasks--;
            } else if (worker[kTaskInfo]) {
                worker[kTaskInfo].done(err, null);
                worker[kTaskInfo] = null;
                this.activeTasks--;
            }
            // Don't push back to freeWorkers — the exit handler will
            // fire next and handle respawn or cleanup.
        });

        // Capture stderr from the worker to surface the real error
        worker.stderr?.on('data', (data: Buffer) => {
            logger.error(
                { threadId: worker.threadId },
                `Worker stderr: ${data.toString().trimEnd()}`,
            );
        });

        worker.on('exit', (code: number) => {
            if (this.closed) return;

            // Remove the dead worker from both arrays
            this.workers = this.workers.filter(w => w !== worker);
            this.freeWorkers = this.freeWorkers.filter(w => w !== worker);

            const respawns = worker[kRespawnCount] ?? 0;

            if (code !== 0 && respawns < MAX_WORKER_RESPAWNS) {
                logger.warn(
                    { threadId: worker.threadId, exitCode: code, respawns: respawns + 1 },
                    'Worker exited unexpectedly — respawning',
                );

                const replacement = this._createWorker();
                replacement[kRespawnCount] = respawns + 1;
                this._attachListeners(replacement);
                this.workers.push(replacement);
                this.freeWorkers.push(replacement);
                this.emit(kWorkerFreedEvent);
            } else if (code !== 0) {
                logger.error(
                    { threadId: worker.threadId, exitCode: code, maxRespawns: MAX_WORKER_RESPAWNS },
                    'Worker exceeded max respawns — not replacing',
                );
            }
        });
    }

    runTask(task: unknown, callback: TaskCallback): TaskHandle {
        if (this.freeWorkers.length === 0) {
            const entry: QueueEntry = { task, callback, stopped: false };
            this.tasks.push(entry);
            return {
                stop: () => {
                    if (!entry.stopped) {
                        entry.stopped = true;
                        // Fire callback so the engine counts it as completed
                        callback(null, 'stopped');
                    }
                },
            };
        }

        return this._dispatchToWorker(task, callback);
    }

    private _dispatchToWorker(task: unknown, callback: TaskCallback): TaskHandle {
        this.activeTasks++;
        const worker = this.freeWorkers.pop()!;
        worker[kTaskInfo] = new WorkerPoolTaskInfo(callback);
        worker.postMessage(task);

        // Task timeout — terminates the worker if it hangs
        const timeout = setTimeout(() => {
            logger.warn({ threadId: worker.threadId }, 'Worker task timed out — terminating');
            if (worker[kTaskInfo]) {
                worker[kTaskInfo].done(new Error('Worker task timed out'), null);
                worker[kTaskInfo] = null;
                this.activeTasks--;
            }
            void worker.terminate(); // exit handler will respawn
        }, WORKER_TASK_TIMEOUT_MS);

        const clearTaskTimeout = (): void => { clearTimeout(timeout); };
        worker.once('message', clearTaskTimeout);
        worker.once('error', clearTaskTimeout);

        return {
            stop: () => {
                clearTaskTimeout();
                try { worker.postMessage({ type: 'stop' }); } catch { /* worker already closed */ }
            },
        };
    }

    /**
     * Determines whether a worker message signals task completion (final)
     * vs. an intermediate streaming result.
     */
    private _isStreamFinalMessage(result: unknown): boolean {
        if (typeof result === 'string') return true; // 'completed successfully'
        if (result && typeof result === 'object') {
            const msg = result as Record<string, unknown>;
            // Error messages or explicit done signals are final
            if (msg.err !== undefined) return true;
            if (msg.type === 'done') return true;
        }
        return false;
    }

    /**
     * Like `runTask`, but keeps the worker allocated for multiple messages.
     * Intermediate `{ type: 'results' }` messages fire `onMessage`;
     * the final message fires `onComplete` and frees the worker.
     */
    runStreamingTask(
        task: unknown,
        onMessage: StreamMessageCallback,
        onComplete: TaskCallback,
    ): TaskHandle {
        if (this.freeWorkers.length === 0) {
            const entry: QueueEntry = { task, callback: onComplete, stopped: false };
            this.tasks.push(entry);
            return {
                stop: () => {
                    if (!entry.stopped) {
                        entry.stopped = true;
                        onComplete(null, 'stopped');
                    }
                },
            };
        }

        return this._dispatchStreamingToWorker(task, onMessage, onComplete);
    }

    private _dispatchStreamingToWorker(
        task: unknown,
        onMessage: StreamMessageCallback,
        onComplete: TaskCallback,
    ): TaskHandle {
        this.activeTasks++;
        const worker = this.freeWorkers.pop()!;
        worker[kStreamInfo] = new StreamingTaskInfo(onMessage, onComplete);
        worker.postMessage(task);

        // Rolling timeout — resets on every message from the worker
        let timeout: ReturnType<typeof setTimeout>;

        const resetTimeout = (): void => {
            clearTimeout(timeout);
            timeout = setTimeout(() => {
                logger.warn({ threadId: worker.threadId }, 'Streaming worker task timed out — terminating');
                if (worker[kStreamInfo]) {
                    worker[kStreamInfo].done(new Error('Worker task timed out'), null);
                    worker[kStreamInfo] = null;
                    this.activeTasks--;
                }
                void worker.terminate();
            }, WORKER_TASK_TIMEOUT_MS);
        };

        resetTimeout();

        // Reset timeout on every message (worker stays alive between pages)
        const messageResetHandler = (): void => { resetTimeout(); };
        worker.on('message', messageResetHandler);

        const clearAll = (): void => {
            clearTimeout(timeout);
            worker.removeListener('message', messageResetHandler);
        };

        // Clean up on error — streaming done handler already fires via _attachListeners
        worker.once('error', () => { clearAll(); });
        // Clean up on final message by listening for the worker being freed
        const origDone = worker[kStreamInfo].done.bind(worker[kStreamInfo]);
        worker[kStreamInfo].done = (err: Error | null, result: unknown): void => {
            clearAll();
            origDone(err, result);
        };

        return {
            stop: () => {
                clearAll();
                try { worker.postMessage({ type: 'stop' }); } catch { /* worker already closed */ }
            },
        };
    }

    // ─── Observability ────────────────────────────────────────────────────────

    get size(): number { return this.workers.length; }
    get available(): number { return this.freeWorkers.length; }
    get pending(): number { return this.tasks.length; }
    get active(): number { return this.activeTasks; }

    // ─── Lifecycle ────────────────────────────────────────────────────────────

    close(): void {
        this.closed = true;

        // Drain remaining queued tasks with cancellation
        for (const entry of this.tasks) {
            if (!entry.stopped) {
                entry.callback(new Error('WorkerPool closed'), null);
            }
        }
        this.tasks = [];

        // Terminate all active workers
        for (const worker of this.workers) {
            if (worker[kStreamInfo]) {
                worker[kStreamInfo].done(new Error('WorkerPool closed'), null);
                worker[kStreamInfo] = null;
            }
            if (worker[kTaskInfo]) {
                worker[kTaskInfo].done(new Error('WorkerPool closed'), null);
                worker[kTaskInfo] = null;
            }
            void worker.terminate();
        }

        this.workers = [];
        this.freeWorkers = [];
        this.activeTasks = 0;
    }
}
