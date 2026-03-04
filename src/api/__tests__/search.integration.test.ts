import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import createApp from '../server.js';
import type { AppContext } from '../middleware/context.js';

// ─── Mocks ───────────────────────────────────────────────────────────────────

// Mock config before it tries to read env vars
vi.mock('../../config.js', () => ({
    config: {
        ENGINE_TIMEOUT_MS: 10_000,
    },
}));

// Mock ConnectionManager for health check
vi.mock('../../services/connection_manager.js', () => ({
    default: {
        getInstance: () => ({
            isMongoReady: true,
            isRedisReady: true,
        }),
    },
}));

// Suppress logger
vi.mock('../../utils/logger.js', () => ({
    default: {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
    },
}));

function createMockCtx(overrides: Partial<{
    searchResult: { searchId: string; totalTasks: number };
    searchItems: Record<string, unknown>;
}> = {}): AppContext {
    const {
        searchResult = { searchId: 'abc-123', totalTasks: 2 },
        searchItems = { items: [], total: 0, page: 1, pageSize: 20, totalPages: 0 },
    } = overrides;

    const engine = {
        search: vi.fn().mockResolvedValue(searchResult),
        on: vi.fn((_event: string, cb: (evt: unknown) => void) => {
            // Simulate immediate search:complete
            setTimeout(() => cb({
                searchId: searchResult.searchId,
                results: [],
                errors: [],
            }), 5);
        }),
        removeListener: vi.fn(),
        stopSearch: vi.fn(),
    };

    const dbService = {
        searchItems: vi.fn().mockResolvedValue(searchItems),
    };

    return { engine, dbService } as unknown as AppContext;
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

    it('returns 200 with valid query', async () => {
        const app = createApp(ctx);
        const res = await request(app).get('/api/search?q=the+matrix');
        expect(res.status).toBe(200);
        expect(res.body).toHaveProperty('searchId', 'abc-123');
        expect(res.body).toHaveProperty('query', 'the matrix');
        expect(res.body).toHaveProperty('totalTasks', 2);
        expect(res.body).toHaveProperty('errorCount');
        expect(res.body).toHaveProperty('results');
    });

    it('returns immediately when totalTasks is 0', async () => {
        ctx = createMockCtx({ searchResult: { searchId: 'no-tasks', totalTasks: 0 } });
        const app = createApp(ctx);
        const res = await request(app).get('/api/search?q=nothing');
        expect(res.status).toBe(200);
        expect(res.body.totalTasks).toBe(0);
        expect(res.body.results).toEqual({ items: [], total: 0, page: 1, pageSize: 20, totalPages: 0 });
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
