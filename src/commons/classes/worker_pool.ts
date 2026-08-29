import { AsyncResource } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import { Worker } from 'node:worker_threads';
import { fileURLToPath, URL } from 'node:url';
import path from 'node:path';
import logger from '../utils/logger.js';
import { config } from '../config.js';
import { MAX_WORKER_RESPAWNS } from '../constants.js';

const WORKER_TASK_TIMEOUT_MS = config.WORKER_TASK_TIMEOUT_MS;
const QUEUE_WAIT_TIMEOUT_MS = config.QUEUE_WAIT_TIMEOUT_MS;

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
/**
 * Set the moment a worker is known to be going away (its `exit` fired). A
 * retired worker must never be handed another task — workers are long-lived and
 * are returned to `freeWorkers` after every task, so without this flag the
 * synchronous `kWorkerFreedEvent` could dispatch to a thread that is already
 * tearing down.
 */
const kRetired = Symbol('kRetired');
interface RespawnableWorker extends WorkerWithTaskInfo {
    [kRespawnCount]?: number;
    [kRetired]?: boolean;
}

interface QueueEntry {
    task: unknown;
    callback: TaskCallback;
    onProgress?: StreamMessageCallback;
    stopped: boolean;
    /** Streaming entries only — replayed when the entry is finally dispatched. */
    onMessage?: StreamMessageCallback;
    /** Fails the entry if it is never dispatched (see QUEUE_WAIT_TIMEOUT_MS). */
    timer?: ReturnType<typeof setTimeout>;
}

class WorkerPoolTaskInfo extends AsyncResource {
    private callback: TaskCallback;
    public onProgress?: StreamMessageCallback;

    constructor(callback: TaskCallback, onProgress?: StreamMessageCallback) {
        super('WorkerPoolTaskInfo');
        this.callback = callback;
        this.onProgress = onProgress;
    }

    progress(data: unknown): void {
        if (this.onProgress) {
            this.runInAsyncScope(this.onProgress, null, data);
        }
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
            // Skip entries that were stopped (or timed out) while queued
            while (this.tasks.length > 0 && this.tasks[0]!.stopped) {
                const dead = this.tasks.shift()!;
                clearTimeout(dead.timer);
            }
            if (this.tasks.length === 0) return;
            if (!this._hasFreeWorker()) return;

            const entry = this.tasks.shift()!;
            clearTimeout(entry.timer);
            if (entry.onMessage) {
                this._dispatchStreamingToWorker(entry.task, entry.onMessage, entry.callback);
            } else {
                this._dispatchToWorker(entry.task, entry.callback, entry.onProgress);
            }
        });
    }

    /** True when at least one live (non-retired) worker is idle. */
    private _hasFreeWorker(): boolean {
        return this.freeWorkers.some((w) => !w[kRetired]);
    }

    /**
     * Pops the next idle worker, discarding any that retired while sitting in
     * `freeWorkers`. Returns null when the pool has nothing live to offer.
     */
    private _takeFreeWorker(): RespawnableWorker | null {
        while (this.freeWorkers.length > 0) {
            const worker = this.freeWorkers.pop()!;
            if (!worker[kRetired]) return worker;
        }
        return null;
    }

    /**
     * Last-resort guard against a fully drained pool: workers are long-lived, so
     * an empty `workers` array means every thread died. Rebuild rather than
     * queueing tasks that could never be dispatched.
     */
    private _ensureWorkers(): void {
        if (this.closed || this.workers.length > 0) return;
        logger.error({ threads: this._numThreads }, 'Worker pool drained — recreating workers');
        for (let i = 0; i < this._numThreads; i++) {
            this.addNewWorker();
        }
    }

    /** Monotonic counter to give each spawned worker a unique label. */
    private _workerSeq = 0;

    /** Derives a short, human-friendly base name from the worker file path. */
    private _workerBaseName(): string {
        const base = path.basename(this.workerFile).replace(/\.(ts|js|mjs|cjs)$/, '');
        return base || 'worker';
    }

    /**
     * Creates a new Worker using the dev bootstrap (.mjs + tsx) or
     * the compiled .js file in production.
     */
    private _createWorker(): RespawnableWorker {
        const isDev = config.NODE_ENV === 'development';
        const workerName = `${this._workerBaseName()}-${++this._workerSeq}`;

        if (isDev) {
            // tsx remaps import.meta.url to dist/ so we must use process.cwd()
            // to reliably locate the src/ bootstrap and worker files.
            const bootstrapPath = path.resolve(process.cwd(), 'src/commons/classes/worker_bootstrap.mjs');
            // workerFile is relative to src/commons/classes/ (e.g. '../processors/api_processor.ts')
            const workerPath = path.resolve(process.cwd(), 'src/commons/classes', this.workerFile);

            return new Worker(bootstrapPath, {
                workerData: { workerPath, workerName },
                stderr: true,
                name: workerName,
            }) as RespawnableWorker;
        }

        // Production: workers are compiled to .js by `tsc`.
        const jsFile = this.workerFile.replace(/\.ts$/, '.js');
        const workerPath = fileURLToPath(new URL(jsFile, import.meta.url));
        return new Worker(workerPath, {
            workerData: { workerName },
            stderr: true,
            name: workerName,
        }) as RespawnableWorker;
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
            // Only an explicit `{ __taskDone: true }` envelope ends a task; every
            // other message is intermediate. See `_isTerminal`.
            const terminal = this._isTerminal(result);
            const payload = terminal ? (result as { payload?: unknown }).payload : result;

            // ── Streaming task ──
            if (worker[kStreamInfo]) {
                if (!terminal) {
                    worker[kStreamInfo].message(result);
                    return; // Don't free worker — more messages expected
                }
                worker[kStreamInfo].done(null, payload);
                worker[kStreamInfo] = null;
                this._releaseWorker(worker);
            }
            // ── Regular (one-shot) task ──
            else if (worker[kTaskInfo]) {
                // Intermediate messages (e.g. `{ type: 'saved' }`, per-page
                // `{ type: 'results' }`) do NOT complete the task — forward them
                // to onProgress and keep the worker busy until the terminal one.
                if (!terminal) {
                    worker[kTaskInfo].progress(result);
                    return;
                }

                worker[kTaskInfo].done(null, payload);
                worker[kTaskInfo] = null;
                this._releaseWorker(worker);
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
            // Mark first: a synchronous `kWorkerFreedEvent` elsewhere in this
            // tick must not hand this thread another task.
            worker[kRetired] = true;
            if (this.closed) return;

            // Remove the dead worker from both arrays
            this.workers = this.workers.filter(w => w !== worker);
            this.freeWorkers = this.freeWorkers.filter(w => w !== worker);

            // Fail any task still attached to this worker. The 'error' event
            // handler normally does this, but it doesn't fire when a worker
            // calls process.exit() directly or crashes natively. Without this,
            // the engine never sees the task complete and the HTTP request hangs.
            const exitErr = new Error(`Worker exited with code ${code}`);
            if (worker[kStreamInfo]) {
                worker[kStreamInfo].done(exitErr, null);
                worker[kStreamInfo] = null;
                this.activeTasks--;
            } else if (worker[kTaskInfo]) {
                worker[kTaskInfo].done(exitErr, null);
                worker[kTaskInfo] = null;
                this.activeTasks--;
            }

            const respawns = worker[kRespawnCount] ?? 0;

            // Workers are long-lived and keep their port open across tasks, so
            // ANY exit is abnormal — including code 0. Replacing only on a
            // non-zero code is what let the pool silently drain to nothing after
            // the first search, leaving every later request to queue forever.
            if (respawns < MAX_WORKER_RESPAWNS) {
                logger.warn(
                    { threadId: worker.threadId, exitCode: code, respawns: respawns + 1 },
                    'Worker exited — respawning',
                );

                const replacement = this._createWorker();
                replacement[kRespawnCount] = respawns + 1;
                this._attachListeners(replacement);
                this.workers.push(replacement);
                this.freeWorkers.push(replacement);
                this.emit(kWorkerFreedEvent);
            } else {
                logger.error(
                    { threadId: worker.threadId, exitCode: code, maxRespawns: MAX_WORKER_RESPAWNS },
                    'Worker exceeded max respawns — not replacing',
                );
            }
        });
    }

    runTask(task: unknown, callback: TaskCallback, onProgress?: StreamMessageCallback): TaskHandle {
        this._ensureWorkers();

        if (!this._hasFreeWorker()) {
            return this._enqueue({ task, callback, onProgress, stopped: false });
        }

        return this._dispatchToWorker(task, callback, onProgress);
    }

    /**
     * Parks a task until a worker frees up. The wait is bounded: a queued entry
     * used to sit here indefinitely with no timer of its own (only dispatched
     * tasks were timed), so a starved pool stalled callers past their own
     * deadlines instead of failing fast.
     */
    private _enqueue(entry: QueueEntry): TaskHandle {
        this.tasks.push(entry);

        if (QUEUE_WAIT_TIMEOUT_MS > 0) {
            entry.timer = setTimeout(() => {
                if (entry.stopped) return;
                entry.stopped = true;
                this.tasks = this.tasks.filter((e) => e !== entry);
                logger.error(
                    { queued: this.tasks.length, workers: this.workers.length, active: this.activeTasks },
                    'Worker queue wait timed out — failing task',
                );
                entry.callback(new Error('Worker queue wait timed out'), null);
            }, QUEUE_WAIT_TIMEOUT_MS);
        }

        return {
            stop: () => {
                if (entry.stopped) return;
                entry.stopped = true;
                clearTimeout(entry.timer);
                // Fire callback so the engine counts it as completed
                entry.callback(null, 'stopped');
            },
        };
    }

    private _dispatchToWorker(task: unknown, callback: TaskCallback, onProgress?: StreamMessageCallback): TaskHandle {
        const worker = this._takeFreeWorker();
        if (!worker) {
            // Raced with a retirement between the free check and here.
            return this._enqueue({ task, callback, onProgress, stopped: false });
        }

        this.activeTasks++;

        // Task timeout — terminates the worker if it hangs without producing
        // ANY message (progress or final). Reset on every message received.
        let timeout: ReturnType<typeof setTimeout>;
        let settled = false;

        const onTimeout = (): void => {
            logger.warn({ threadId: worker.threadId }, 'Worker task timed out — terminating');
            if (worker[kTaskInfo]) {
                worker[kTaskInfo].done(new Error('Worker task timed out'), null);
                worker[kTaskInfo] = null;
                this.activeTasks--;
            }
            void worker.terminate(); // exit handler will respawn
        };

        const resetTimeout = (): void => {
            clearTimeout(timeout);
            if (worker[kTaskInfo]) {
                timeout = setTimeout(onTimeout, WORKER_TASK_TIMEOUT_MS);
            }
        };

        // Workers outlive their tasks now, so per-task listeners MUST be removed
        // when the task settles or they accumulate for the life of the thread.
        const cleanup = (): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            worker.removeListener('message', resetTimeout);
            worker.removeListener('error', cleanup);
        };

        worker[kTaskInfo] = new WorkerPoolTaskInfo((err, result) => {
            cleanup();
            callback(err, result);
        }, onProgress);

        timeout = setTimeout(onTimeout, WORKER_TASK_TIMEOUT_MS);
        worker.on('message', resetTimeout);
        worker.once('error', cleanup);

        worker.postMessage(task);

        return {
            stop: () => {
                try { worker.postMessage({ type: 'stop' }); } catch { /* worker already gone */ }
            },
        };
    }

    /**
     * A worker message ends its task only when it carries the explicit
     * `{ __taskDone: true, payload }` envelope that `api_processor`'s `postDone`
     * produces. Everything else is intermediate.
     *
     * The pool used to INFER this from the message shape, treating anything that
     * wasn't `{ type: 'saved' }` as terminal. That misread the per-page
     * `{ type: 'results' }` messages the live and stream paths emit, completing a
     * task while its worker was still producing — which is unrecoverable now that
     * workers are reused for many tasks.
     */
    private _isTerminal(result: unknown): boolean {
        return !!result
            && typeof result === 'object'
            && (result as Record<string, unknown>)['__taskDone'] === true;
    }

    /**
     * Returns a worker to the idle set after it finishes a task, and lets a
     * queued task claim it. A worker whose `exit` has already fired is dropped
     * instead — it can never serve another task.
     */
    private _releaseWorker(worker: RespawnableWorker): void {
        this.activeTasks--;
        if (worker[kRetired]) return;
        // Completing a task proves this thread is healthy, so it should not
        // carry an earlier failure's respawn budget for the rest of its life.
        worker[kRespawnCount] = 0;
        this.freeWorkers.push(worker);
        this.emit(kWorkerFreedEvent);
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
        this._ensureWorkers();

        if (!this._hasFreeWorker()) {
            return this._enqueue({ task, callback: onComplete, onMessage, stopped: false });
        }

        return this._dispatchStreamingToWorker(task, onMessage, onComplete);
    }

    private _dispatchStreamingToWorker(
        task: unknown,
        onMessage: StreamMessageCallback,
        onComplete: TaskCallback,
    ): TaskHandle {
        const worker = this._takeFreeWorker();
        if (!worker) {
            return this._enqueue({ task, callback: onComplete, onMessage, stopped: false });
        }

        this.activeTasks++;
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
            clearTimeout(entry.timer);
            if (!entry.stopped) {
                entry.stopped = true;
                entry.callback(new Error('WorkerPool closed'), null);
            }
        }
        this.tasks = [];

        // Terminate all active workers
        for (const worker of this.workers) {
            worker[kRetired] = true;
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
