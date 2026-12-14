import type { Request, Response, NextFunction } from 'express';
import { randomUUID } from 'node:crypto';
import { sanitizeSearchQuery } from '../../commons/utils/sanitize.js';
import { MAX_PAGE_SIZE, DEFAULT_PAGE_SIZE } from '../../commons/constants.js';
import { config } from '../../commons/config.js';
import logger from '../../commons/utils/logger.js';
import { SpanRecorder } from '../../commons/utils/spans.js';
import type { PaginatedResponse, ReevItem } from '../../commons/types/engine.js';
import ConnectionManager from '../../commons/services/connection_manager.js';
import { normaliseKey } from '../../commons/quality/consensus.js';
import type { SearchEventBus, SearchBusEvent } from '../../commons/services/search_event_bus.js';

/**
 * Maximum delay (ms) the controller will wait before querying the DB.
 * Short-circuited as soon as the requested page fills or the consumer reports
 * `complete` on the per-search event bus channel.
 */
const SEARCH_WAIT_MS = config.SEARCH_WAIT_MS;
const SEARCH_FIRST_BYTE_MS = config.SEARCH_FIRST_BYTE_MS;
// Guarded like any env-derived number: NaN would make every comparison false.
const EXHAUSTED_TTL_SECONDS = Number.isFinite(config.SEARCH_EXHAUSTED_TTL_SECONDS)
    ? config.SEARCH_EXHAUSTED_TTL_SECONDS
    : 6 * 3600;
const EXHAUSTED_KEY_PREFIX = 'search:exhausted:';

/** Re-reads after a `complete` that the query has not caught up with yet. */
const READ_SETTLE_ATTEMPTS = 4;
const READ_SETTLE_DELAY_MS = 250;
/** Coalesces a burst of `saved` events into one page re-read. */
const PAGE_CHECK_DEBOUNCE_MS = 150;

/** A page is complete when it holds as many items as were asked for. */
export function isComplete(page: { items: unknown[] }, pageSize: number): boolean {
    return page.items.length >= pageSize;
}

function redisOrNull(): ReturnType<ConnectionManager['getRedisClient']> | null {
    const cm = ConnectionManager.getInstance();
    return cm.isRedisReady ? cm.getRedisClient() : null;
}

/**
 * Whether a previous search for this phrase ran to a clean completion without
 * being able to fill a page. Without the marker a phrase with fewer results
 * than `pageSize` would publish a search on every request, forever.
 * Redis trouble reads as "not exhausted": the cost is one extra search.
 */
async function isExhausted(searchPhraseKey: string): Promise<boolean> {
    if (EXHAUSTED_TTL_SECONDS <= 0) return false;
    try {
        const redis = redisOrNull();
        return redis ? (await redis.exists(EXHAUSTED_KEY_PREFIX + searchPhraseKey)) === 1 : false;
    } catch {
        return false;
    }
}

async function markExhausted(searchPhraseKey: string): Promise<void> {
    if (EXHAUSTED_TTL_SECONDS <= 0) return;
    try {
        const redis = redisOrNull();
        if (redis) await redis.set(EXHAUSTED_KEY_PREFIX + searchPhraseKey, '1', { EX: EXHAUSTED_TTL_SECONDS });
    } catch (err) {
        logger.debug({ err, searchPhraseKey }, 'search: could not set exhaustion marker');
    }
}

/**
 * Why the wait ended.
 *  - `filled`   the requested page is complete
 *  - `complete` every source ran to the end cleanly — the phrase is exhausted
 *  - `ended`    the search ended without exhausting the sources (stopped at its
 *               target, or sources errored), so "no more" is NOT established
 *  - `timeout`  the deadline hit first
 *  - `error`    the bus could not be subscribed to at all
 */
export type WaitOutcome = 'filled' | 'complete' | 'ended' | 'timeout' | 'error';

export interface WaitForPageOptions {
    /** Publishes the task; invoked only once the subscription is bound. */
    onReady: () => void;
    /** Re-reads the page and reports whether it is now complete. */
    isSatisfied: () => Promise<boolean>;
    waitMs: number;
}

/**
 * Subscribes to the event bus, invokes `onReady` (which publishes the task)
 * only once the subscription is bound, then waits until the requested page
 * fills, the search completes for `searchId`, or `waitMs` elapses.
 *
 * On each `saved` event the page is re-read (debounced) and the wait resolves
 * `filled` once `isSatisfied()` says so. Reads never overlap.
 *
 * **Subscribing before publishing is load-bearing.** `SearchEventBus` is
 * at-most-once: "an event published before any subscriber has bound its queue
 * is dropped". Publishing first let a *fast* consumer fire `saved` into a void
 * and the request sat out the full wait for data that was ready in 400 ms.
 */
export async function waitForPage(
    bus: SearchEventBus,
    searchId: string,
    opts: WaitForPageOptions,
): Promise<WaitOutcome> {
    let resolveOutcome: (value: WaitOutcome) => void = () => {};
    const done = new Promise<WaitOutcome>((resolve) => { resolveOutcome = resolve; });
    let finished = false;
    const finish = (outcome: WaitOutcome): void => {
        finished = true;
        resolveOutcome(outcome);
    };

    // How many sources this search dispatched, and how many have failed. If
    // every one errors, nothing will ever be saved and waiting out the timeout
    // buys nothing.
    let expected: number | null = null;
    let errored = 0;

    let debounce: ReturnType<typeof setTimeout> | null = null;
    let checking = false;
    let recheck = false;

    const check = async (): Promise<void> => {
        if (finished) return;
        if (checking) { recheck = true; return; }
        checking = true;
        try {
            do {
                recheck = false;
                if (await opts.isSatisfied()) { finish('filled'); return; }
            } while (recheck && !finished);
        } catch (err) {
            logger.debug({ err, searchId }, 'waitForPage: page check failed');
        } finally {
            checking = false;
        }
    };

    const scheduleCheck = (): void => {
        if (debounce || finished) return;
        debounce = setTimeout(() => { debounce = null; void check(); }, PAGE_CHECK_DEBOUNCE_MS);
    };

    const handler = (evt: SearchBusEvent): void => {
        if (evt.searchId !== searchId) return;
        switch (evt.type) {
            case 'started': {
                const p = evt.payload as { totalTasks?: number } | undefined;
                if (typeof p?.totalTasks === 'number') {
                    expected = p.totalTasks;
                    if (expected === 0) finish('complete');
                }
                break;
            }
            case 'saved': {
                const p = evt.payload as { count?: number } | undefined;
                if (typeof p?.count === 'number' && p.count > 0) scheduleCheck();
                break;
            }
            case 'error':
                errored++;
                if (expected !== null && errored >= expected) finish('ended');
                break;
            case 'complete': {
                const p = evt.payload as { truncated?: boolean; errorCount?: number } | undefined;
                const clean = p?.truncated !== true && (p?.errorCount ?? 0) === 0;
                finish(clean ? 'complete' : 'ended');
                break;
            }
        }
    };

    let unsubscribe: (() => Promise<void>) | null = null;
    try {
        unsubscribe = await bus.subscribe(searchId, handler);
    } catch (err) {
        logger.warn({ err, searchId }, 'waitForPage: subscribe failed — publishing anyway');
        // The search itself should still run; we just cannot watch it.
        opts.onReady();
        return 'error';
    }

    // Armed only once the queue is bound, so the budget measures the consumer's
    // work rather than our own setup.
    const timer = setTimeout(() => finish('timeout'), opts.waitMs);

    opts.onReady();

    try {
        return await done;
    } finally {
        clearTimeout(timer);
        if (debounce) clearTimeout(debounce);
        finished = true;
        try { await unsubscribe(); } catch (err) {
            logger.debug({ err, searchId }, 'waitForPage: unsubscribe failed');
        }
    }
}

/**
 * GET /api/search?q=<query>&page=&pageSize=&wait=<ms>
 *
 * Publishes to the search consumer based on whether the requested page is
 * **complete**, not on how old the stored data is:
 *
 *   1. read the page from Mongo (indexed, a few ms);
 *   2. if it holds `pageSize` items, respond immediately — nothing is published;
 *   3. if the phrase is already known to be exhausted, respond with the short
 *      page as-is — nothing is published;
 *   4. otherwise subscribe, publish a full-depth search with
 *      `targetCount = page * pageSize`, wait until the page fills / the search
 *      completes / the deadline hits, and respond with the re-read page.
 *
 * Keeping stored data fresh is the entity refresher's job, not this endpoint's.
 *
 * The response is always the re-read DB page (sorted by `quality.overall, _id`),
 * so it naturally contains items that were already stored plus newly saved
 * ones; there is no in-memory merge. It carries `hasMore` rather than
 * `total`/`totalPages`: an exact count over a collection the consumer is still
 * writing into is a fiction.
 */
export async function searchHandler(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
        const { dbService, searchPublisher, eventBus } = req.ctx;

        const query = sanitizeSearchQuery(req.query['q'] as string | undefined);
        if (!query) {
            res.status(400).json({ error: 'Missing required query parameter: q' });
            return;
        }

        const page = Math.max(1, parseInt(req.query['page'] as string, 10) || 1);
        const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(req.query['pageSize'] as string, 10) || DEFAULT_PAGE_SIZE));
        const searchPhraseKey = normaliseKey(query);

        // Per-request deadline, clamped to the hard cap. An explicit `?wait=` is
        // honoured as-is; otherwise the budget depends on whether we have
        // anything to fall back on.
        const requestedWait = parseInt(req.query['wait'] as string, 10);
        const explicitWait = Number.isFinite(requestedWait) && requestedWait > 0
            ? Math.min(SEARCH_WAIT_MS, requestedWait)
            : null;

        const searchId = randomUUID();
        const spans = new SpanRecorder(searchId, query);
        spans.start('total');

        // Cancel the search only if the CLIENT goes away before we answer.
        // Stopping it after a normal response would kill work that is still on
        // track to fill the store, so the next request would repeat it.
        let responded = false;
        req.on('close', () => {
            if (responded) return;
            try {
                searchPublisher.publishStop(searchId);
            } catch (err) {
                logger.debug({ err, searchId }, 'search: stop publish failed');
            }
        });

        const readPage = (): Promise<PaginatedResponse<ReevItem>> => spans.time('db_read', () =>
            dbService.searchItems({ searchPhrase: query, page, pageSize, withTotal: false }));

        const respond = (
            results: PaginatedResponse<ReevItem>,
            flags: { partial: boolean; cached: boolean; published: boolean; exhausted: boolean },
        ): void => {
            res.json({
                searchId,
                query,
                results,
                // The consumer may still be working; `partial` says so explicitly
                // rather than letting the client mistake a deadline for an answer.
                partial: flags.partial,
                cached: flags.cached,
                published: flags.published,
                exhausted: flags.exhausted,
                ...(flags.published ? { depth: 'full' } : {}),
            });
            responded = true;
            spans.end('total');
            spans.flush({ page, pageSize, returned: results.items.length });
        };

        // ── 1. Read first ──
        const cached = await readPage();

        if (isComplete(cached, pageSize)) {
            spans.tag('outcome', 'complete-page');
            respond(cached, { partial: false, cached: true, published: false, exhausted: false });
            return;
        }

        // ── 2. Short page, but the sources are known to have nothing more ──
        if (await isExhausted(searchPhraseKey)) {
            spans.tag('outcome', 'exhausted');
            respond(cached, { partial: false, cached: true, published: false, exhausted: true });
            return;
        }

        // ── 3. Subscribe, publish, wait for the page to fill ──
        // A cold phrase gets the full budget (cutting the wait short returns an
        // empty body, which is strictly worse than waiting); a warm one gets the
        // short first-byte deadline.
        const haveSomethingToShow = cached.items.length > 0;
        const waitMs = explicitWait ?? (haveSomethingToShow ? SEARCH_FIRST_BYTE_MS : SEARCH_WAIT_MS);
        spans.tag('cold', !haveSomethingToShow);

        spans.start('wait');
        const outcome = await waitForPage(eventBus, searchId, {
            waitMs,
            isSatisfied: async () => isComplete(await readPage(), pageSize),
            onReady: () => {
                searchPublisher.publish(query, {
                    searchId,
                    depth: 'full',
                    targetCount: page * pageSize,
                });
            },
        });
        spans.end('wait');

        let results = await readPage();

        // `complete` follows the last write, but the event can still land a beat
        // before the documents are visible to this query. Returning empty here
        // would waste the entire wait we just spent.
        if (results.items.length === 0 && (outcome === 'complete' || outcome === 'ended')) {
            spans.start('settle');
            for (let attempt = 0; attempt < READ_SETTLE_ATTEMPTS; attempt++) {
                await new Promise((resolve) => setTimeout(resolve, READ_SETTLE_DELAY_MS));
                results = await readPage();
                if (results.items.length > 0) break;
            }
            spans.end('settle');
        }

        const complete = isComplete(results, pageSize);
        // Exhausted only when every source ran to the end cleanly and the page is
        // still short — a filled page says nothing about what lies beyond it.
        const exhausted = !complete && outcome === 'complete';
        if (exhausted) await markExhausted(searchPhraseKey);

        spans.tag('outcome', outcome);
        respond(results, {
            partial: !complete && !exhausted,
            cached: false,
            published: true,
            exhausted,
        });

        // NOTE: the consumer deliberately keeps working past the response when
        // the deadline hit first — letting it finish is what fills the store so
        // the NEXT request is a plain read.
    } catch (error) {
        next(error);
    }
}
