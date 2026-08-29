/**
 * WorkerPool reuse and recovery.
 *
 * The regression these cover: workers used to be single-shot (`parentPort.once`
 * + `parentPort.close()`) while the pool returned them to `freeWorkers` as if
 * reusable and only respawned on a non-zero exit. Every pool therefore drained
 * to nothing after one round of tasks, and the next search's tasks queued
 * forever — which surfaced as the direct-search endpoint timing out and
 * returning no data from page 2 onward.
 */
import { describe, it, expect, afterEach } from 'vitest';

// WorkerPool reads NODE_ENV (dev = load the .ts worker through the tsx
// bootstrap) and QUEUE_WAIT_TIMEOUT_MS from `config`, which is evaluated once at
// import time — so both must be set before the module is pulled in.
process.env['NODE_ENV'] = 'development';
process.env['QUEUE_WAIT_TIMEOUT_MS'] = '2500';

const { default: WorkerPool } = await import('./worker_pool.js');
type Pool = InstanceType<typeof WorkerPool>;

/** Path is resolved relative to `src/commons/classes/` by WorkerPool. */
const ECHO_WORKER = '__tests__/fixtures/echo_worker.ts';

/** Spawning a worker boots tsx, so these tests need more than the 10s default. */
const TIMEOUT = 30_000;

const pools: Pool[] = [];

function makePool(threads: number): Pool {
    const pool = new WorkerPool(threads, ECHO_WORKER);
    pools.push(pool);
    return pool;
}

function run(pool: Pool, task: unknown, onProgress?: (m: unknown) => void): Promise<unknown> {
    return new Promise((resolve, reject) => {
        pool.runTask(task, (err, result) => (err ? reject(err) : resolve(result)), onProgress);
    });
}

/** Polls until `predicate` holds or the budget runs out. */
async function waitFor(predicate: () => boolean, budgetMs = 10_000): Promise<void> {
    const deadline = Date.now() + budgetMs;
    while (!predicate()) {
        if (Date.now() > deadline) throw new Error('waitFor: condition never became true');
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
}

afterEach(() => {
    for (const pool of pools.splice(0)) pool.close();
});

describe('WorkerPool', () => {
    it('reuses a worker across sequential tasks', { timeout: TIMEOUT }, async () => {
        const pool = makePool(1);

        for (let i = 0; i < 5; i++) {
            const result = await run(pool, { echo: `task-${i}` });

            expect(result).toBe(`task-${i}`);
            // The pool must neither shrink nor lose the worker it just used.
            expect(pool.size).toBe(1);
            expect(pool.pending).toBe(0);
            await waitFor(() => pool.available === 1);
        }
    });

    it('serves more concurrent tasks than it has threads', { timeout: TIMEOUT }, async () => {
        const pool = makePool(2);

        const results = await Promise.all(
            Array.from({ length: 5 }, (_, i) => run(pool, { echo: i, delayMs: 20 })),
        );

        expect(results).toEqual([0, 1, 2, 3, 4]);
        expect(pool.pending).toBe(0);
        await waitFor(() => pool.available === 2 && pool.active === 0);
    });

    it('forwards intermediate messages as progress and completes exactly once',
        { timeout: TIMEOUT }, async () => {
            const pool = makePool(1);
            const progress: unknown[] = [];
            let completions = 0;

            const result = await new Promise<unknown>((resolve, reject) => {
                pool.runTask(
                    { echo: 'done', progress: 3 },
                    (err, res) => {
                        completions++;
                        if (err) reject(err); else resolve(res);
                    },
                    (msg) => progress.push(msg),
                );
            });

            expect(result).toBe('done');
            expect(completions).toBe(1);
            expect(progress).toEqual([
                { type: 'saved', count: 1 },
                { type: 'saved', count: 2 },
                { type: 'saved', count: 3 },
            ]);
        });

    it('respawns after a worker dies and still serves the next task',
        { timeout: TIMEOUT }, async () => {
            const pool = makePool(1);

            await expect(run(pool, { exit: 1 })).rejects.toThrow(/exited with code/);

            await waitFor(() => pool.size === 1 && pool.available === 1);
            await expect(run(pool, { echo: 'after-crash' })).resolves.toBe('after-crash');
        });

    it('respawns after a clean exit too', { timeout: TIMEOUT }, async () => {
        // A worker that returns to `freeWorkers` but has actually exited is the
        // exact shape of the original bug — code 0 used to skip the respawn.
        const pool = makePool(1);

        await expect(run(pool, { exit: 0 })).rejects.toThrow(/exited with code 0/);

        await waitFor(() => pool.size === 1 && pool.available === 1);
        await expect(run(pool, { echo: 'after-clean-exit' })).resolves.toBe('after-clean-exit');
    });

    it('fails a task that waits too long in the queue instead of hanging',
        { timeout: TIMEOUT }, async () => {
            const pool = makePool(1);

            // Occupy the only worker forever, then queue behind it.
            void run(pool, { silent: true }).catch(() => { /* killed by close() */ });
            await waitFor(() => pool.active === 1);

            await expect(run(pool, { echo: 'queued' })).rejects.toThrow(/queue wait timed out/);
            expect(pool.pending).toBe(0);
        });
});
