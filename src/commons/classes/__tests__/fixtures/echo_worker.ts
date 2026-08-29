/**
 * Minimal worker fixture for the WorkerPool tests.
 *
 * Speaks the same protocol as the real `api_processor` worker: it stays alive
 * across tasks and ends each one with the explicit `{ __taskDone: true }`
 * envelope. Each field of the task drives one behaviour the pool needs to cope
 * with (progress messages, slow tasks, a thread that dies mid-task, a task that
 * never replies).
 */
import { isMainThread, parentPort } from 'node:worker_threads';

export interface EchoTask {
    /** Value echoed back as the terminal payload. */
    echo?: unknown;
    /** Number of intermediate `{ type: 'saved' }` messages to emit first. */
    progress?: number;
    /** Delay before the terminal message. */
    delayMs?: number;
    /** Kill the thread mid-task instead of replying. */
    exit?: number;
    /** Never reply — holds the worker busy so later tasks have to queue. */
    silent?: boolean;
}

if (!isMainThread && parentPort) {
    const port = parentPort;

    port.on('message', async (task: EchoTask & { type?: string }) => {
        if (task?.type === 'stop') return;

        if (typeof task.exit === 'number') {
            process.exit(task.exit);
        }

        for (let i = 0; i < (task.progress ?? 0); i++) {
            port.postMessage({ type: 'saved', count: i + 1 });
        }

        if (task.delayMs) {
            await new Promise<void>((resolve) => setTimeout(resolve, task.delayMs));
        }

        if (task.silent) return;

        port.postMessage({ __taskDone: true, payload: task.echo });
    });
}
