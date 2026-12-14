/**
 * Span timing for the search request path.
 *
 * `SearchTaskMessage.publishedAt` has always been written and never read. It is
 * the seed for a trace: without one, every latency fix is a guess, and the
 * publish-before-subscribe race in particular is invisible in aggregate latency
 * — it looks like "the sources are slow" rather than "we missed the event".
 *
 * Deliberately tiny: a Map of marks and one structured log line per search. No
 * dependency, no exporter, no sampling. Timing the request path must not itself
 * cost anything measurable.
 */

import logger from './logger.js';

/** The hops worth naming on the search path. */
export type SpanName =
    | 'queue_wait'    // publishedAt → consumer received the message
    | 'worker_start'  // consumer dispatch → worker's first line
    | 'upstream'      // worker start → first upstream 200
    | 'crawl'         // page fetching (ai_enriched sources)
    | 'ai'            // LLM calls
    | 'enrich'        // upstream → pipeline complete
    | 'persist'       // pipeline → write complete
    | 'notify'        // `saved` posted → API handler received it
    | 'db_read'       // searchItems in → out
    | 'total';        // request in → res.json()

/**
 * Collects durations for one search. Marks are absolute epoch-ms so a span can
 * start in one process (the API's `publishedAt`) and end in another.
 */
export class SpanRecorder {
    private readonly spans = new Map<string, number>();
    private readonly marks = new Map<string, number>();

    constructor(
        readonly searchId: string,
        readonly query: string,
    ) {}

    /** Records a duration directly (for spans that cross a process boundary). */
    record(name: SpanName | string, durationMs: number): void {
        if (!Number.isFinite(durationMs) || durationMs < 0) return;
        this.spans.set(name, Math.round(durationMs));
    }

    /** Starts a span. */
    start(name: SpanName | string): void {
        this.marks.set(name, Date.now());
    }

    /** Ends a span started with {@link start}. No-op if it was never started. */
    end(name: SpanName | string): void {
        const started = this.marks.get(name);
        if (started === undefined) return;
        this.marks.delete(name);
        this.record(name, Date.now() - started);
    }

    /** Times an awaited operation, recording the span even when it throws. */
    async time<T>(name: SpanName | string, fn: () => Promise<T>): Promise<T> {
        this.start(name);
        try {
            return await fn();
        } finally {
            this.end(name);
        }
    }

    /** Adds a duration to a span that can occur many times per search (crawl, ai). */
    add(name: SpanName | string, durationMs: number): void {
        if (!Number.isFinite(durationMs) || durationMs < 0) return;
        this.spans.set(name, (this.spans.get(name) ?? 0) + Math.round(durationMs));
    }

    /** Arbitrary counters/flags to log alongside the timings. */
    private readonly tags: Record<string, unknown> = {};
    tag(key: string, value: unknown): void {
        this.tags[key] = value;
    }

    /** Emits one structured line per search. */
    flush(extra: Record<string, unknown> = {}): void {
        logger.info(
            {
                searchId: this.searchId,
                query: this.query,
                spans: Object.fromEntries(this.spans),
                ...this.tags,
                ...extra,
            },
            'search timing',
        );
    }
}

/**
 * Queue lag: how long the task sat between the API publishing it and the
 * consumer picking it up. Reads the `publishedAt` the publisher already sets.
 */
export function queueWaitMs(publishedAt: unknown): number | undefined {
    if (typeof publishedAt !== 'number' || !Number.isFinite(publishedAt)) return undefined;
    const lag = Date.now() - publishedAt;
    return lag >= 0 ? lag : undefined;
}
