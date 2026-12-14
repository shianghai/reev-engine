import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import createApp from '../server.js';
import type { AppContext } from '../middleware/context.js';

// ─── Mocks ───────────────────────────────────────────────────────────────────

// Hoisted so the connection-manager mock below can close over it.
const redisState = vi.hoisted(() => ({
    keys: new Set<string>(),
    exists: vi.fn(),
    set: vi.fn(),
}));

vi.mock('../../commons/config.js', () => ({
    config: {
        ENGINE_TIMEOUT_MS: 10_000,
        SEARCH_WAIT_MS: 80,
        SEARCH_FIRST_BYTE_MS: 80,
        SEARCH_EXHAUSTED_TTL_SECONDS: 3600,
        RABBITMQ_SEARCH_QUEUE: 'reev.search.requests',
    },
}));

vi.mock('../../commons/services/connection_manager.js', () => ({
    default: {
        getInstance: () => ({
            isMongoReady: true,
            isRedisReady: true,
            getRedisClient: () => ({ exists: redisState.exists, set: redisState.set }),
        }),
    },
}));

vi.mock('../../commons/utils/logger.js', () => ({
    default: {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        fatal: vi.fn(),
    },
}));

type BusEvent = { type: string; payload?: Record<string, unknown> };
type Page = { items: unknown[]; page: number; pageSize: number; hasMore: boolean };

const page = (n: number, pageSize = 20): Page => ({
    items: Array.from({ length: n }, (_, i) => ({ id: `i${i}` })),
    page: 1,
    pageSize,
    hasMore: false,
});

/**
 * `reads` are the successive DB pages (the last repeats); `events` are the bus
 * events the "consumer" emits shortly after the controller subscribes.
 */
function createMockCtx(opts: { reads?: Page[]; events?: BusEvent[] } = {}): AppContext {
    const { reads = [page(0)], events = [] } = opts;

    const searchItems = vi.fn();
    reads.forEach((r, i) => {
        if (i === reads.length - 1) searchItems.mockResolvedValue(r);
        else searchItems.mockResolvedValueOnce(r);
    });

    // Records the order of bus/publisher calls so a test can assert that the
    // subscription is bound BEFORE the task is published — the event bus is
    // at-most-once, so publishing first drops the event and costs a full wait.
    const order: string[] = [];

    const searchPublisher = {
        publishStop: vi.fn(),
        publish: vi.fn().mockImplementation((query: string, o?: { searchId?: string }) => {
            order.push('publish');
            return { searchId: o?.searchId, query, stream: false, publishedAt: Date.now() };
        }),
    };

    const eventBus = {
        init: vi.fn().mockResolvedValue(undefined),
        publish: vi.fn().mockResolvedValue(undefined),
        subscribe: vi.fn().mockImplementation(async (id: string, handler: (evt: unknown) => void) => {
            order.push('subscribe');
            // The consumer's events, emitted once the task has been "published".
            events.forEach((evt, i) => {
                setTimeout(() => handler({ ...evt, searchId: id }), 5 + i * 5);
            });
            return async () => undefined;
        }),
        __order: order,
    };

    return { dbService: { searchItems }, searchPublisher, eventBus } as unknown as AppContext;
}

const publisherOf = (ctx: AppContext) =>
    ctx.searchPublisher as unknown as { publish: ReturnType<typeof vi.fn>; publishStop: ReturnType<typeof vi.fn> };
const dbOf = (ctx: AppContext) =>
    ctx.dbService as unknown as { searchItems: ReturnType<typeof vi.fn> };

const SAVED: BusEvent = { type: 'saved', payload: { count: 1 } };
const COMPLETE: BusEvent = { type: 'complete', payload: { errorCount: 0 } };

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('GET /api/search', () => {
    beforeEach(() => {
        redisState.keys.clear();
        redisState.exists.mockReset().mockImplementation(async (k: string) => (redisState.keys.has(k) ? 1 : 0));
        redisState.set.mockReset().mockImplementation(async (k: string) => { redisState.keys.add(k); return 'OK'; });
    });

    it('returns 400 when query param is missing', async () => {
        const res = await request(createApp(createMockCtx())).get('/api/search');
        expect(res.status).toBe(400);
        expect(res.body).toHaveProperty('error');
    });

    it('returns 400 for blank query', async () => {
        const res = await request(createApp(createMockCtx())).get('/api/search?q=   ');
        expect(res.status).toBe(400);
    });

    it('serves a FULL page straight from the store without publishing', async () => {
        const ctx = createMockCtx({ reads: [page(5, 5)] });
        const res = await request(createApp(ctx)).get('/api/search?q=the+matrix&pageSize=5');

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ published: false, exhausted: false, partial: false, cached: true });
        expect(res.body.results.items).toHaveLength(5);
        expect(publisherOf(ctx).publish).not.toHaveBeenCalled();
        const bus = ctx.eventBus as unknown as { subscribe: ReturnType<typeof vi.fn> };
        expect(bus.subscribe).not.toHaveBeenCalled();
    });

    it('publishes for a SHORT page and returns the filled page', async () => {
        const ctx = createMockCtx({
            reads: [page(2, 5), page(5, 5)],
            events: [SAVED],
        });
        const res = await request(createApp(ctx)).get('/api/search?q=the+matrix&pageSize=5');

        expect(res.body).toMatchObject({ published: true, exhausted: false, partial: false, cached: false });
        expect(res.body.results.items).toHaveLength(5);
        expect(res.body.searchId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/);
        expect(publisherOf(ctx).publish).toHaveBeenCalledWith(
            'the matrix',
            expect.objectContaining({ searchId: res.body.searchId, depth: 'full', targetCount: 5 }),
        );
    });

    it('asks for enough depth to fill the requested page, not just the first', async () => {
        const ctx = createMockCtx({ reads: [page(0), page(10, 10)], events: [SAVED] });
        await request(createApp(ctx)).get('/api/search?q=test&page=3&pageSize=10');
        expect(publisherOf(ctx).publish).toHaveBeenCalledWith(
            'test',
            expect.objectContaining({ targetCount: 30 }),
        );
    });

    it('marks the phrase exhausted when the search completes cleanly with a short page', async () => {
        const ctx = createMockCtx({ reads: [page(2, 5)], events: [COMPLETE] });
        const res = await request(createApp(ctx)).get('/api/search?q=The+Matrix&pageSize=5');

        expect(res.body).toMatchObject({ published: true, exhausted: true, partial: false });
        expect(redisState.set).toHaveBeenCalledWith('search:exhausted:the matrix', '1', { EX: 3600 });
    });

    it('does NOT publish again for an exhausted phrase', async () => {
        redisState.keys.add('search:exhausted:the matrix');
        const ctx = createMockCtx({ reads: [page(2, 5)] });
        const res = await request(createApp(ctx)).get('/api/search?q=the+matrix&pageSize=5');

        expect(res.body).toMatchObject({ published: false, exhausted: true, partial: false });
        expect(res.body.results.items).toHaveLength(2);
        expect(publisherOf(ctx).publish).not.toHaveBeenCalled();
    });

    it('does not mark exhausted when the search was cut short or sources errored', async () => {
        const truncated = createMockCtx({
            reads: [page(2, 5)],
            events: [{ type: 'complete', payload: { errorCount: 0, truncated: true } }],
        });
        const r1 = await request(createApp(truncated)).get('/api/search?q=alpha&pageSize=5');
        expect(r1.body).toMatchObject({ exhausted: false, partial: true });

        const errored = createMockCtx({
            reads: [page(2, 5)],
            events: [{ type: 'complete', payload: { errorCount: 2 } }],
        });
        const r2 = await request(createApp(errored)).get('/api/search?q=beta&pageSize=5');
        expect(r2.body).toMatchObject({ exhausted: false, partial: true });

        expect(redisState.set).not.toHaveBeenCalled();
    });

    it('returns partial:true when the deadline hits before the page fills', async () => {
        const ctx = createMockCtx({ reads: [page(2, 5)] });
        const started = Date.now();
        const res = await request(createApp(ctx)).get('/api/search?q=the+matrix&pageSize=5');

        expect(res.body).toMatchObject({ published: true, exhausted: false, partial: true });
        expect(res.body.results.items).toHaveLength(2);
        expect(Date.now() - started).toBeGreaterThanOrEqual(75);
        expect(redisState.set).not.toHaveBeenCalled();
    });

    it('subscribes to the event bus BEFORE publishing the task', async () => {
        // The bus is at-most-once: publishing first let a fast consumer's
        // `saved` land in a void and the request sat out the entire wait.
        const ctx = createMockCtx({ events: [SAVED] });
        await request(createApp(ctx)).get('/api/search?q=the+matrix');
        const bus = ctx.eventBus as unknown as { __order: string[] };
        expect(bus.__order).toEqual(['subscribe', 'publish']);
    });

    it('does NOT cancel the search after a normal response', async () => {
        // Stopping once we have answered would kill work still on track to
        // fill the store, so the next request would repeat it.
        const ctx = createMockCtx({ events: [COMPLETE] });
        await request(createApp(ctx)).get('/api/search?q=the+matrix');
        expect(publisherOf(ctx).publishStop).not.toHaveBeenCalled();
    });

    it('re-reads when `complete` beats the query, instead of returning empty', async () => {
        const ctx = createMockCtx({
            reads: [page(0), page(0), page(0), page(1)],
            events: [COMPLETE],
        });
        const res = await request(createApp(ctx)).get('/api/search?q=the+matrix');
        expect(res.body.results.items).toHaveLength(1);
    });

    it('falls back to a normal fan-out when Redis is unavailable', async () => {
        redisState.exists.mockRejectedValue(new Error('redis down'));
        const ctx = createMockCtx({ reads: [page(2, 5)], events: [COMPLETE] });
        const res = await request(createApp(ctx)).get('/api/search?q=the+matrix&pageSize=5');
        expect(res.status).toBe(200);
        expect(res.body.published).toBe(true);
    });

    it('defaults page=1 and pageSize=20', async () => {
        const ctx = createMockCtx({ events: [COMPLETE] });
        await request(createApp(ctx)).get('/api/search?q=test');
        // `withTotal: false` is load-bearing: countDocuments was a second full
        // pass over the filter on every request.
        expect(dbOf(ctx).searchItems).toHaveBeenCalledWith({
            searchPhrase: 'test', page: 1, pageSize: 20, withTotal: false,
        });
    });

    it('respects custom page and pageSize params', async () => {
        const ctx = createMockCtx({ events: [COMPLETE] });
        await request(createApp(ctx)).get('/api/search?q=test&page=3&pageSize=50');
        expect(dbOf(ctx).searchItems).toHaveBeenCalledWith({
            searchPhrase: 'test', page: 3, pageSize: 50, withTotal: false,
        });
    });

    it('clamps pageSize to 100 max', async () => {
        const ctx = createMockCtx({ events: [COMPLETE] });
        await request(createApp(ctx)).get('/api/search?q=test&pageSize=999');
        expect(dbOf(ctx).searchItems).toHaveBeenCalledWith(expect.objectContaining({ pageSize: 100 }));
    });

    it('sanitizes control chars from query', async () => {
        const res = await request(createApp(createMockCtx({ events: [COMPLETE] }))).get('/api/search?q=hello%00world');
        expect(res.status).toBe(200);
        expect(res.body.query).toBe('hello world');
    });
});

describe('GET /health', () => {
    it('returns 200 with status ok', async () => {
        const ctx = createMockCtx();
        const res = await request(createApp(ctx)).get('/health');
        expect(res.status).toBe(200);
        expect(res.body).toHaveProperty('status', 'ok');
        expect(res.body).toHaveProperty('uptime');
    });
});

describe('404 handler', () => {
    it('returns 404 for unknown routes', async () => {
        const res = await request(createApp(createMockCtx())).get('/unknown/route');
        expect(res.status).toBe(404);
        expect(res.body).toHaveProperty('error', 'Not found');
    });
});
