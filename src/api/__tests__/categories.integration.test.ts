import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import createApp from '../server.js';
import type { AppContext } from '../middleware/context.js';
import { getCategoryKeys } from '../../commons/schemas/schema_registry.js';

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
        getInstance: () => ({ isMongoReady: true, isRedisReady: true }),
    },
}));

vi.mock('../../commons/utils/logger.js', () => ({
    default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

// The categories handler reads only the schema registry, so an empty context
// is enough to stand the app up.
const ctx = {} as AppContext;

interface CategoryPayload {
    count: number;
    domains: Array<{ key: string; label: string }>;
    categories: Array<{
        key: string;
        label: string;
        domain: string;
        domainLabel: string;
        description: string;
        dynamic: boolean;
        subcategories: string[];
    }>;
    subcategories: string[];
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('GET /api/categories', () => {
    it('lists every registered category with its subcategories', async () => {
        const res = await request(createApp(ctx)).get('/api/categories');
        expect(res.status).toBe(200);

        const body = res.body as CategoryPayload;
        const registryKeys = getCategoryKeys();
        expect(body.count).toBe(registryKeys.length);
        expect(body.categories.map((c) => c.key).sort()).toEqual([...registryKeys].sort());

        const movie = body.categories.find((c) => c.key === 'movie');
        expect(movie).toMatchObject({ label: 'Movie', domain: 'entertainment', domainLabel: 'Entertainment' });
        expect(movie?.subcategories).toContain('Documentary');
    });

    it('gives every category a domain and a non-empty subcategory list', async () => {
        const res = await request(createApp(ctx)).get('/api/categories');
        const body = res.body as CategoryPayload;
        const domainKeys = new Set(body.domains.map((d) => d.key));

        for (const c of body.categories) {
            expect(domainKeys.has(c.domain), `${c.key} has an unknown domain "${c.domain}"`).toBe(true);
            expect(c.subcategories.length, `${c.key} has no subcategories`).toBeGreaterThan(0);
        }
    });

    it('serves a flat, deduplicated subcategory list covering every category', async () => {
        const res = await request(createApp(ctx)).get('/api/categories');
        const body = res.body as CategoryPayload;

        expect(body.subcategories.length).toBeGreaterThan(0);
        expect(new Set(body.subcategories).size).toBe(body.subcategories.length);
        expect([...body.subcategories]).toEqual([...body.subcategories].sort((a, b) => a.localeCompare(b)));

        // Every per-category suggestion appears in the flat list, and the flat
        // list invents nothing beyond them.
        const perCategory = new Set(body.categories.flatMap((c) => c.subcategories));
        expect([...perCategory].sort()).toEqual([...body.subcategories].sort());
    });

    it('omits the inferenced pseudo-category by default', async () => {
        const res = await request(createApp(ctx)).get('/api/categories');
        expect((res.body as CategoryPayload).categories.some((c) => c.key === 'inferenced')).toBe(false);
    });

    it('appends the inferenced pseudo-category on request', async () => {
        const res = await request(createApp(ctx)).get('/api/categories?inferenced=true');
        const body = res.body as CategoryPayload;
        const inferenced = body.categories.find((c) => c.key === 'inferenced');
        expect(inferenced).toBeDefined();
        expect(inferenced?.domain).toBe('special');
        expect(body.count).toBe(getCategoryKeys().length + 1);
    });
});

describe('GET /api/admin/categories', () => {
    it('serves the same payload as the public route', async () => {
        const app = createApp(ctx);
        const [pub, admin] = await Promise.all([
            request(app).get('/api/categories?inferenced=true'),
            request(app).get('/api/admin/categories?inferenced=true'),
        ]);
        expect(admin.status).toBe(200);
        expect(admin.body).toEqual(pub.body);
    });
});
