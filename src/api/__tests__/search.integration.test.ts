import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import createApp from '../server.js';
import type { AppContext } from '../middleware/context.js';

// ─── Mocks ───────────────────────────────────────────────────────────────────

vi.mock('../../commons/config.js', () => ({
    config: {
        ENGINE_TIMEOUT_MS: 10_000,
        SEARCH_WAIT_MS: 50,
        RABBITMQ_SEARCH_QUEUE: 'reev.search.requests',
    },
}));

vi.mock('../../commons/services/connection_manager.js', () => ({
    default: {
        getInstance: () => ({
            isMongoReady: true,
            isRedisReady: true,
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

function createMockCtx(overrides: Partial<{
    searchId: string;
    searchItems: Record<string, unknown>;
    fastPath: boolean;
}> = {}): AppContext {
    const {
        searchId = 'abc-123',
        searchItems = { items: [], total: 0, page: 1, pageSize: 20, totalPages: 0 },
        fastPath = true,
    } = overrides;

    const dbService = {
        searchItems: vi.fn().mockResolvedValue(searchItems),
    };

    const searchPublisher = {
        publish: vi.fn().mockImplementation(() => ({
            searchId,
            query: 'mock',
            stream: false,
            publishedAt: Date.now(),
        })),
    };

    const eventBus = {
        init: vi.fn().mockResolvedValue(undefined),
        publish: vi.fn().mockResolvedValue(undefined),
        subscribe: vi.fn().mockImplementation(async (_id: string, handler: (evt: unknown) => void) => {
            if (fastPath) {
                // Simulate the consumer publishing a `saved` event almost immediately.
                setTimeout(() => handler({ type: 'saved', searchId, payload: { count: 1 } }), 5);
            }
            return async () => undefined;
        }),
    };

    return { dbService, searchPublisher, eventBus } as unknown as AppContext;
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('GET /api/search', () => {
    let ctx: AppContext;

    beforeEach(() => {
        ctx = createMockCtx();
    });

    it('returns 400 when query param is missing', async () => {
        const app = createApp(ctx);
        const res = await request(app).get('/api/search');
        expect(res.status).toBe(400);
        expect(res.body).toHaveProperty('error');
    });

    it('returns 400 for blank query', async () => {
        const app = createApp(ctx);
        const res = await request(app).get('/api/search?q=   ');
        expect(res.status).toBe(400);
    });

    it('publishes to RabbitMQ and returns 200 with valid query', async () => {
        const app = createApp(ctx);
        const res = await request(app).get('/api/search?q=the+matrix');
        expect(res.status).toBe(200);
        expect(res.body).toHaveProperty('searchId', 'abc-123');
        expect(res.body).toHaveProperty('query', 'the matrix');
        expect(res.body).toHaveProperty('results');

        const publisher = ctx.searchPublisher as unknown as { publish: ReturnType<typeof vi.fn> };
        expect(publisher.publish).toHaveBeenCalledWith('the matrix');
    });

    it('defaults page=1 and pageSize=20', async () => {
        const app = createApp(ctx);
        await request(app).get('/api/search?q=test');

        const dbService = ctx.dbService as unknown as { searchItems: ReturnType<typeof vi.fn> };
        expect(dbService.searchItems).toHaveBeenCalledWith({
            searchPhrase: 'test',
            page: 1,
            pageSize: 20,
        });
    });

    it('respects custom page and pageSize params', async () => {
        const app = createApp(ctx);
        await request(app).get('/api/search?q=test&page=3&pageSize=50');

        const dbService = ctx.dbService as unknown as { searchItems: ReturnType<typeof vi.fn> };
        expect(dbService.searchItems).toHaveBeenCalledWith({
            searchPhrase: 'test',
            page: 3,
            pageSize: 50,
        });
    });

    it('clamps pageSize to 100 max', async () => {
        const app = createApp(ctx);
        await request(app).get('/api/search?q=test&pageSize=999');

        const dbService = ctx.dbService as unknown as { searchItems: ReturnType<typeof vi.fn> };
        expect(dbService.searchItems).toHaveBeenCalledWith(
            expect.objectContaining({ pageSize: 100 }),
        );
    });

    it('sanitizes control chars from query', async () => {
        const app = createApp(ctx);
        const res = await request(app).get('/api/search?q=hello%00world');
        expect(res.status).toBe(200);
        expect(res.body.query).toBe('hello world');
    });
});

describe('GET /health', () => {
    it('returns 200 with status ok', async () => {
        const ctx = createMockCtx();
        const app = createApp(ctx);
        const res = await request(app).get('/health');
        expect(res.status).toBe(200);
        expect(res.body).toHaveProperty('status', 'ok');
        expect(res.body).toHaveProperty('uptime');
    });
});

describe('404 handler', () => {
    it('returns 404 for unknown routes', async () => {
        const ctx = createMockCtx();
        const app = createApp(ctx);
        const res = await request(app).get('/unknown/route');
        expect(res.status).toBe(404);
        expect(res.body).toHaveProperty('error', 'Not found');
    });
});
