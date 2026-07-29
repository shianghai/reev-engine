/**
 * Admin controller for the Search Aggregator Portal.
 *
 * Handles every `/api/admin/*` endpoint: CRUD over the engine's real artifacts
 * — persisted items (MongoDB), plugin manifests (YAML files) and the `.env` —
 * plus a Run Search endpoint that proxies to the engine when it's up and
 * simulates results otherwise.
 *
 * These handlers used to live in a standalone Express server (`src/admin`); they
 * now run inside the main API so the portal is served by a single process.
 */
import type { Request, Response, NextFunction } from 'express';
import { parse as parseYaml } from 'yaml';

import { config } from '../../commons/config.js';
import logger from '../../commons/utils/logger.js';
import { MAX_PAGE_SIZE, DEFAULT_PAGE_SIZE } from '../../commons/constants.js';
import { isValidSearchId } from '../../commons/utils/sanitize.js';
import ConnectionManager from '../../commons/services/connection_manager.js';
import { SearchPaginationCache } from '../../commons/services/search_pagination_cache.js';
import type { AppContext } from '../middleware/context.js';
import type { ReevItem } from '../../commons/types/engine.js';
import type { SearchBusEvent } from '../../commons/services/search_event_bus.js';
import { validateManifest } from '../../commons/plugins/manifest_validator.js';
import { waitForFirstSave } from './search_controller.js';
import * as items from '../admin/items.js';
import * as plugins from '../admin/plugins.js';
import * as env from '../admin/env.js';

/** Reported as the engine URL on the status endpoint (searches now run in-process). */
const ENGINE_URL = process.env['ENGINE_URL'] || `http://localhost:${config.PORT}`;

/** Bounded wait for the consumer to persist first results before the admin
 *  search endpoint reads them back — so the request can't hang indefinitely. */
const ADMIN_SEARCH_WAIT_MS = config.ENGINE_TIMEOUT_MS;

/** Wraps an async handler so rejected promises reach the Express error handler. */
const wrap =
    (fn: (req: Request, res: Response) => Promise<unknown>) =>
    (req: Request, res: Response, next: NextFunction): void => {
        fn(req, res).catch(next);
    };

// ─── Health / status ─────────────────────────────────────────────────────────
export const statusHandler = wrap(async (_req, res) => {
    await items.init();
    res.json({
        status: 'ok',
        itemsBacking: items.backingStore(),
        pluginsDir: plugins.pluginsDir(),
        envFile: env.envPath(),
        engineUrl: ENGINE_URL,
    });
});

// ─── Items ───────────────────────────────────────────────────────────────────
export const listItemsHandler = wrap(async (req, res) => {
    const { search, category, trustTier } = req.query as Record<string, string>;
    const page = Math.max(1, parseInt(String(req.query['page'] ?? ''), 10) || 1);
    const pageSize = Math.min(
        MAX_PAGE_SIZE,
        Math.max(1, parseInt(String(req.query['pageSize'] ?? ''), 10) || DEFAULT_PAGE_SIZE),
    );
    const result = await items.listItems({ search, category, trustTier, page, pageSize });
    res.json(result);
});

export const getItemHandler = wrap(async (req, res) => {
    const item = await items.getItem(String(req.params['id']));
    if (!item) return res.status(404).json({ error: 'Item not found' });
    return res.json(item);
});

export const deleteItemHandler = wrap(async (req, res) => {
    const ok = await items.deleteItem(String(req.params['id']));
    return res.json({ deleted: ok });
});

export const bulkDeleteItemsHandler = wrap(async (req, res) => {
    const ids = (req.body?.ids as string[]) || [];
    const count = await items.deleteItems(ids);
    res.json({ deleted: count });
});

export const createItemHandler = wrap(async (req, res) => {
    const created = await items.insertItem(req.body as items.Item);
    res.status(201).json(created);
});

// ─── Plugins ─────────────────────────────────────────────────────────────────
export const listPluginsHandler = wrap(async (_req, res) => res.json({ plugins: await plugins.listPlugins() }));

export const getPluginHandler = wrap(async (req, res) => {
    const plugin = await plugins.getPlugin(String(req.params['name']));
    if (!plugin) return res.status(404).json({ error: 'Plugin not found' });
    return res.json(plugin);
});

export const createPluginHandler = wrap(async (req, res) => {
    const created = await plugins.createPlugin(req.body as plugins.PortalPlugin);
    res.status(201).json(created);
});

export const updatePluginHandler = wrap(async (req, res) => {
    const name = String(req.params['name']);
    const body = (req.body ?? {}) as plugins.PortalPlugin;

    // Guard 1: PUT is an update, not an upsert — the plugin must already exist.
    const existing = await plugins.getPlugin(name);
    if (!existing) return res.status(404).json({ error: 'Plugin not found' });

    // Guard 2: the manifest's own name must match the URL, so an update can't
    // be written to the wrong directory (or silently rename the plugin).
    if (body.name && body.name !== name) {
        return res.status(400).json({
            error: `Plugin name mismatch: URL "${name}" does not match body "${body.name}"`,
        });
    }

    const saved = await plugins.savePlugin(name, { ...body, name });
    return res.json(saved);
});

export const deletePluginHandler = wrap(async (req, res) => {
    await plugins.deletePlugin(String(req.params['name']));
    return res.json({ deleted: true });
});

interface PluginValidationResult {
    valid: boolean;
    errors: string[];
    warnings: string[];
}

/**
 * POST /api/admin/plugins/validate
 * Body: { yaml?: string, manifest?: object, name?: string }
 *
 * Validates a plugin definition supplied either as raw YAML text (the portal's
 * YAML view) or as a manifest object (the form view):
 *   1. YAML must parse (when `yaml` is given).
 *   2. Required fields / structure are checked with the same validator the
 *      engine uses at load time, so the portal and runtime agree.
 *   3. `name` is immutable — it maps to the plugin's folder on disk — so if an
 *      expected `name` is provided it must match the manifest's `name`.
 *
 * Always responds 200 with the result; `valid: false` is a normal outcome, not
 * an HTTP error.
 */
export const validatePluginHandler = wrap(async (req, res) => {
    const body = (req.body ?? {}) as { yaml?: string; manifest?: unknown; name?: string };

    let manifest: unknown;
    if (typeof body.yaml === 'string') {
        try {
            manifest = parseYaml(body.yaml);
        } catch (err) {
            const e = err as Error & { linePos?: Array<{ line: number; col: number }> };
            const at = e.linePos?.[0];
            const result: PluginValidationResult = {
                valid: false,
                errors: [`YAML parse error: ${e.message.split('\n')[0]}${at ? ` (line ${at.line})` : ''}`],
                warnings: [],
            };
            return res.json(result);
        }
    } else {
        manifest = body.manifest;
    }

    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
        return res.json({ valid: false, errors: ['Manifest must be a non-null object'], warnings: [] });
    }

    // Default a missing auth block to `{ type: 'none' }`, matching how the
    // engine's loader normalises manifests before validation.
    const m = manifest as Record<string, unknown>;
    if (m['auth'] === undefined) m['auth'] = { type: 'none' };

    const { errors, warnings } = validateManifest(m);
    const allErrors = [...errors];

    // Name immutability: the folder name identifies the plugin on disk.
    const expected = typeof body.name === 'string' ? body.name.trim() : '';
    const actual = String(m['name'] ?? '');
    if (expected && actual && actual !== expected) {
        allErrors.push(`Plugin name cannot be changed: expected "${expected}", got "${actual}"`);
    }

    const result: PluginValidationResult = { valid: allErrors.length === 0, errors: allErrors, warnings };
    return res.json(result);
});

// ─── Environment ─────────────────────────────────────────────────────────────
export const getEnvHandler = wrap(async (_req, res) => res.json({ vars: await env.readEnv() }));

export const updateEnvHandler = wrap(async (req, res) => {
    const vars = (req.body?.vars as env.EnvVar[]) || [];
    res.json({ vars: await env.writeEnv(vars) });
});

// ─── Search ────────────────────────────────────────────────────────────────
interface SearchResult {
    category: string;
    sourceName: string;
    sourceUrl: string;
    sourceEndpoint: string;
    searchPhrase: string;
    trustScore: number;
    trustTier: string;
    itemInfo: Record<string, unknown>;
}

interface SearchOutcome {
    results: SearchResult[];
    page: number;
    pageSize: number;
    /** Total persisted items matching the query/queries (across all pages). */
    total: number;
    totalPages: number;
}

function toSearchResult(item: ReevItem): SearchResult {
    return {
        category: item.category,
        sourceName: item.sourceName,
        sourceUrl: item.sourceUrl ?? '',
        sourceEndpoint: item.sourceEndpoint ?? '',
        searchPhrase: item.searchPhrase,
        trustScore: item.trustScore,
        trustTier: String(item.trustTier),
        itemInfo: item.itemInfo,
    };
}

/**
 * Maps the selected plugin `name`s to the identifiers a persisted result can
 * carry (both the machine `name` and human `displayName`), so engine results
 * can be scoped in the DB query to the sources the operator picked in the portal.
 */
async function selectedSourceNames(sources: string[]): Promise<string[]> {
    if (sources.length === 0) return [];
    const all = await plugins.listPlugins();
    const names = new Set<string>();
    for (const p of all) {
        if (sources.includes(p.name)) {
            names.add(p.name);
            names.add(p.displayName);
        }
    }
    return [...names];
}

/** Reads a positive integer from the request body, falling back to a default. */
function readInt(value: unknown, fallback: number): number {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

interface PagedResults {
    results: SearchResult[];
    total: number;
    totalPages: number;
}

/**
 * Runs one query through the real in-process engine and returns a single page.
 *
 * A fresh search (page 1) publishes a task and waits (bounded) for the consumer
 * to persist first results; later pages read straight from Mongo, since the
 * consumer keeps persisting in the background — so paging never re-triggers the
 * whole search. Any failure propagates so the endpoint reports the exact cause.
 */
async function engineSearch(
    ctx: AppContext,
    query: string,
    sourceNames: string[],
    page: number,
    pageSize: number,
): Promise<PagedResults> {
    const { dbService, searchPublisher, eventBus } = ctx;

    if (page <= 1) {
        const { searchId } = searchPublisher.publish(query);
        await waitForFirstSave(eventBus, searchId, ADMIN_SEARCH_WAIT_MS);
    }

    const paged = await dbService.searchItems({
        searchPhrase: query,
        page,
        pageSize,
        ...(sourceNames.length > 0 ? { sourceNames } : {}),
    });

    return {
        results: paged.items.map(toSearchResult),
        total: paged.total,
        totalPages: paged.totalPages,
    };
}

/**
 * Runs a batch of queries against the real engine for the given page,
 * aggregating results. Totals are summed and page counts are the max across
 * queries, so one pager advances every query together. If any query fails, the
 * error is re-thrown with the offending query attached and a 502 status.
 */
async function runSearches(
    ctx: AppContext,
    queries: string[],
    sources: string[],
    page: number,
    pageSize: number,
): Promise<SearchOutcome> {
    const sourceNames = await selectedSourceNames(sources);
    const results: SearchResult[] = [];
    let total = 0;
    let totalPages = 0;

    for (const q of queries) {
        try {
            const paged = await engineSearch(ctx, q, sourceNames, page, pageSize);
            results.push(...paged.results);
            total += paged.total;
            totalPages = Math.max(totalPages, paged.totalPages);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            logger.error({ err, query: q }, 'Admin search failed');
            throw Object.assign(new Error(`Search failed for "${q}": ${message}`), { status: 502, cause: err });
        }
    }

    return { results, page, pageSize, total, totalPages };
}

/**
 * Validates the requested sources against the plugin manifests and the save
 * intent:
 *   - at least one source is required;
 *   - every source must correspond to an existing plugin (a plugin.yaml);
 *   - when `save` is on, every source must be persistable (`persist !== false`
 *     in its manifest) — a non-persistable source can be previewed but not saved.
 *
 * Throws a 400-tagged error the wrap()/error handler turns into a JSON response.
 */
async function validateSearchSources(sources: string[], save: boolean): Promise<void> {
    if (sources.length === 0) {
        throw Object.assign(new Error('At least one source is required'), { status: 400 });
    }

    const all = await plugins.listPlugins();
    const byName = new Map(all.map((p) => [p.name, p]));

    const unknown = sources.filter((s) => !byName.has(s));
    if (unknown.length > 0) {
        throw Object.assign(
            new Error(`Unknown source(s) — no plugin manifest found for: ${unknown.join(', ')}`),
            { status: 400 },
        );
    }

    if (save) {
        const nonPersistable = sources.filter((s) => byName.get(s)!.persist === false);
        if (nonPersistable.length > 0) {
            throw Object.assign(
                new Error(
                    `Cannot save: source(s) have persistence disabled in their manifest: ${nonPersistable.join(', ')}. ` +
                    `Turn saving off to preview them, or pick persistable sources.`,
                ),
                { status: 400 },
            );
        }
    }
}

interface LiveResultGroup {
    apiName?: string;
    endPointName?: string;
    data: Record<string, unknown>[];
}

/**
 * Subscribes to the cross-process event bus, invokes `onReady` (which publishes
 * the task) only once the subscription is bound, then collects the live
 * (non-persisted) result batches for `searchId` until the search completes or
 * the wait elapses. Aggregates each source's `hasMore` flag.
 *
 * Subscribing before publishing matters: the event bus is at-most-once, so a
 * subscriber that binds after publish can miss early portion results.
 */
async function collectLiveResults(
    ctx: AppContext,
    searchId: string,
    timeoutMs: number,
    onReady: () => void,
): Promise<{ groups: LiveResultGroup[]; hasMore: boolean }> {
    const { eventBus } = ctx;
    const collected: LiveResultGroup[] = [];
    let hasMore = false;

    let resolveDone: () => void = () => {};
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });
    const timer = setTimeout(resolveDone, timeoutMs);

    const handler = (evt: SearchBusEvent): void => {
        if (evt.searchId !== searchId) return;
        if (evt.type === 'result' || evt.type === 'data') {
            const payload = (evt.payload ?? {}) as { apiName?: string; endPointName?: string; items?: { data?: unknown[]; hasMore?: boolean } };
            const items = payload.items;
            if (items?.hasMore) hasMore = true;
            const data = Array.isArray(items?.data) ? (items!.data as Record<string, unknown>[]) : [];
            if (data.length > 0) {
                collected.push({ apiName: payload.apiName, endPointName: payload.endPointName, data });
            }
        } else if (evt.type === 'complete') {
            clearTimeout(timer);
            resolveDone();
        }
    };

    let unsubscribe: (() => Promise<void>) | null = null;
    try {
        unsubscribe = await eventBus.subscribe(searchId, handler);
    } catch (err) {
        clearTimeout(timer);
        logger.warn({ err, searchId }, 'live search: subscribe failed');
        return { groups: [], hasMore: false };
    }

    onReady();
    await done;

    if (unsubscribe) {
        try { await unsubscribe(); } catch (err) {
            logger.debug({ err, searchId }, 'live search: unsubscribe error');
        }
    }
    return { groups: collected, hasMore };
}

/**
 * Preview (save === false) path: runs the query in non-persisting, searchId-scoped
 * paginated mode and assembles SearchResults from the live batches, scoped to the
 * selected sources. `pageSize` is split across sources and each resumes from its
 * cached cursor (`fresh` resets to page 1). Nothing is written to the database.
 */
async function liveSearch(
    ctx: AppContext,
    query: string,
    sources: string[],
    searchId: string,
    pageSize: number,
    fresh: boolean,
): Promise<{ results: SearchResult[]; hasMore: boolean }> {
    const all = await plugins.listPlugins();
    const byName = new Map(all.map((p) => [p.name, p]));
    const byDisplay = new Map(all.map((p) => [p.displayName, p]));
    const selectedDisplay = new Set(
        sources.map((s) => byName.get(s)?.displayName).filter((d): d is string => Boolean(d)),
    );

    const { groups, hasMore } = await collectLiveResults(ctx, searchId, ADMIN_SEARCH_WAIT_MS, () => {
        ctx.searchPublisher.publish(query, { searchId, persist: false, paginate: true, pageSize, fresh, sources });
    });

    const results: SearchResult[] = [];
    for (const group of groups) {
        if (selectedDisplay.size > 0 && group.apiName && !selectedDisplay.has(group.apiName)) continue;
        const plugin = group.apiName ? byDisplay.get(group.apiName) : undefined;
        const endpoint = plugin?.endpoints.find(
            (e) => (e as { name?: string })['name'] === group.endPointName,
        ) as { category?: string } | undefined;

        for (const raw of group.data) {
            const record = (raw ?? {}) as Record<string, unknown>;
            const itemInfo = (record['itemInfo'] && typeof record['itemInfo'] === 'object'
                ? record['itemInfo']
                : record) as Record<string, unknown>;
            results.push({
                category: String(endpoint?.category ?? record['category'] ?? 'web'),
                sourceName: group.apiName ?? String(record['sourceName'] ?? plugin?.displayName ?? 'Engine'),
                sourceUrl: String(plugin?.baseUrl ?? record['sourceUrl'] ?? ''),
                sourceEndpoint: String(group.endPointName ?? record['sourceEndpoint'] ?? ''),
                searchPhrase: query,
                trustScore: Number(plugin?.trustScore?.source ?? record['trustScore'] ?? 5),
                trustTier: String(plugin?.trustScore?.tier ?? record['trustTier'] ?? 'free_structured'),
                itemInfo,
            });
        }
    }
    return { results, hasMore };
}

/**
 * POST /api/admin/search  { query, sources, save?, page?, pageSize? }
 *
 * Searches both persistable and non-persistable sources. The `save` toggle
 * controls persistence:
 *   - save === true  → persisted mode: the engine saves per plugin and the page
 *     is read back from Mongo. Every source must be persistable (validated).
 *   - save === false → preview mode: the search runs live (nothing is written)
 *     as a searchId-scoped paginated search. The client MUST supply a UUID
 *     `searchId`; page 1 opens the session, later pages advance each source's
 *     cursor and require the session to still exist.
 */
export const singleSearchHandler = wrap(async (req, res) => {
    const query = String(req.body?.query ?? '').trim();
    const sources = (req.body?.sources as string[]) || [];
    const save = req.body?.save === true;
    if (!query) {
        return res.status(400).json({ error: 'No query provided' });
    }

    await validateSearchSources(sources, save);

    const page = readInt(req.body?.page, 1);
    const pageSize = Math.min(MAX_PAGE_SIZE, readInt(req.body?.pageSize, DEFAULT_PAGE_SIZE));

    if (save) {
        // Persisted mode — plugins save per their manifest; read the page from Mongo.
        const outcome = await runSearches(req.ctx, [query], sources, page, pageSize);
        return res.json(outcome);
    }

    // Preview mode — searchId-scoped, distributed cursor pagination (nothing persisted).
    const searchId = req.body?.searchId;
    if (!isValidSearchId(searchId)) {
        return res.status(400).json({ error: 'Missing or invalid searchId — a UUID is required' });
    }

    const cache = new SearchPaginationCache(ConnectionManager.getInstance().getRedisClient());
    const fresh = page <= 1;
    let effectivePageSize = pageSize;
    if (fresh) {
        await cache.createSession(searchId, { query, pageSize, createdAt: Date.now() });
    } else {
        const session = await cache.getSession(searchId);
        if (!session) {
            return res.status(400).json({ error: 'Unknown or expired searchId — restart from page 1' });
        }
        effectivePageSize = session.pageSize;
    }

    const { results, hasMore } = await liveSearch(req.ctx, query, sources, searchId, effectivePageSize, fresh);
    return res.json({
        results,
        page,
        pageSize: effectivePageSize,
        // Cursor pagination: totals are forward-only best-effort — `hasMore` is authoritative.
        total: (page - 1) * effectivePageSize + results.length,
        totalPages: hasMore ? page + 1 : page,
        hasMore,
    });
});

/**
 * POST /api/admin/search/bulk  { queries: string[], sources?: string[], page?, pageSize? }
 * Runs many queries (one per line in the portal) through the engine, returning
 * the same page of each query aggregated into one list.
 */
export const bulkSearchHandler = wrap(async (req, res) => {
    const queries = ((req.body?.queries as string[]) || []).map((q) => q.trim()).filter(Boolean);
    const sources = (req.body?.sources as string[]) || [];
    if (queries.length === 0) {
        return res.status(400).json({ error: 'No queries provided' });
    }
    const page = readInt(req.body?.page, 1);
    const pageSize = Math.min(MAX_PAGE_SIZE, readInt(req.body?.pageSize, DEFAULT_PAGE_SIZE));
    const outcome = await runSearches(req.ctx, queries, sources, page, pageSize);
    return res.json(outcome);
});

/** Initialise the admin items store (Mongo/sample) at server startup. */
export async function initAdmin(): Promise<void> {
    await items.init();
    logger.info({ backing: items.backingStore() }, 'Admin: items backing store ready');
}
