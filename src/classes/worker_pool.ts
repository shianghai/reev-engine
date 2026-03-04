import { AsyncResource } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import { Worker } from 'node:worker_threads';
import { fileURLToPath, URL } from 'node:url';
import logger from '../utils/logger.js';
import { MAX_WORKER_RESPAWNS, WORKER_TASK_TIMEOUT_MS } from '../constants.js';

const kTaskInfo = Symbol('kTaskInfo');
const kWorkerFreedEvent = Symbol('kWorkerFreedEvent');

type TaskCallback = (err: Error | null, result: unknown) => void;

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

    private addNewWorker(): void {
        const worker: RespawnableWorker = new Worker(
            fileURLToPath(new URL(this.workerFile, import.meta.url)),
        );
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
            worker[kTaskInfo]?.done(null, result);
            worker[kTaskInfo] = null;
            this.activeTasks--;
            this.freeWorkers.push(worker);
            this.emit(kWorkerFreedEvent);

            if (this.activeTasks === 0 && this.tasks.length === 0) {
                this.emit('done');
            }
        });

        worker.on('error', (err: Error) => {
            if (worker[kTaskInfo]) {
                worker[kTaskInfo].done(err, null);
                worker[kTaskInfo] = null;
                this.activeTasks--;
            } else {
                this.emit('error', err);
            }
            // Don't push back to freeWorkers — the exit handler will
            // fire next and handle respawn or cleanup.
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

                const replacement: RespawnableWorker = new Worker(
                    fileURLToPath(new URL(this.workerFile, import.meta.url)),
                );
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
