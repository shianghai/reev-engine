import 'dotenv/config';
import logger from './utils/logger.js';

// ─── Helpers ─────────────────────────────────────────────────────────────────

function required(key: string): string {
    const val = process.env[key];
    if (!val || val.trim().length === 0) {
        throw new Error(`Missing required environment variable: ${key}`);
    }
    return val.trim();
}

function optional(key: string, fallback: string): string {
    const val = process.env[key];
    return val && val.trim().length > 0 ? val.trim() : fallback;
}

function optionalInt(key: string, fallback: number): number {
    const raw = process.env[key];
    if (!raw) return fallback;
    const parsed = parseInt(raw, 10);
    return Number.isNaN(parsed) ? fallback : parsed;
}

function optionalFloat(key: string, fallback: number): number {
    const raw = process.env[key];
    if (!raw) return fallback;
    const parsed = parseFloat(raw);
    return Number.isNaN(parsed) ? fallback : parsed;
}

// ─── Validated Config ────────────────────────────────────────────────────────

/**
 * Centralised, validated configuration.
 *
 * All environment variables are read and validated **once** at import time.
 * If a required variable is missing, the process throws immediately —
 * fail-fast instead of crashing deep in a service.
 */
export const config = Object.freeze({
    // ── Connections ──────────────────────────────────────────────────────
    MONGODB_URI: required('MONGODB_URI'),
    REDIS_URL: optional('REDIS_URL', 'redis://localhost:6379'),
    MONGO_POOL_SIZE: optionalInt('MONGO_POOL_SIZE', 100),

    // ── AI Service (Anthropic Claude) ────────────────────────────────────
    AI_API_KEY: process.env.AI_API_KEY?.trim() || undefined,
    AI_MODEL: optional('AI_MODEL', 'claude-opus-5'),
    AI_MAX_TOKENS: optionalInt('AI_MAX_TOKENS', 4096),
    AI_RATE_LIMIT_BURST: optionalInt('AI_RATE_LIMIT_BURST', 10),
    AI_RATE_LIMIT_REFILL_RATE: optionalFloat('AI_RATE_LIMIT_REFILL_RATE', 3),
    /** Provider host root. The Anthropic SDK appends `/v1/messages` itself, so a
     *  value ending in `/v1` produces `/v1/v1/messages` and every call 404s —
     *  silently disabling all enrichment. Normalised rather than merely
     *  documented, because the failure looks like a model problem, not a URL one. */
    AI_BASE_URL: optional('AI_BASE_URL', 'https://api.anthropic.com')
        .replace(/\/+$/, '')
        .replace(/\/v1$/i, ''),
    /** How long (ms) to stop calling the AI provider after it rejects our
     *  credentials (401/402/403). Such errors repeat for every caller, so
     *  retrying them just burns the pipeline's time budget; the breaker re-arms
     *  afterwards so a topped-up balance or rotated key recovers by itself. */
    AI_BREAKER_COOLDOWN_MS: optionalInt('AI_BREAKER_COOLDOWN_MS', 60_000),

    // ── Server ───────────────────────────────────────────────────────────
    PORT: optionalInt('PORT', 3000),
    NODE_ENV: optional('NODE_ENV', 'development'),
    LOG_LEVEL: optional('LOG_LEVEL', 'info'),

    // ── Engine ───────────────────────────────────────────────────────────
    ENGINE_TIMEOUT_MS: optionalInt('ENGINE_TIMEOUT_MS', 15_000),
    /** Upper bound (ms) a search endpoint waits for results before responding
     *  with whatever has arrived. A safety net only — endpoints short-circuit as
     *  soon as every source reports (or `complete` arrives). Kept sane so a
     *  dropped/late completion signal can never hang a request indefinitely. */
    /** Safety-net cap (ms) a search endpoint waits for results. Endpoints
     *  short-circuit as soon as every source reports, so this only bites when a
     *  source is genuinely slow. Kept ABOVE WORKER_TASK_TIMEOUT_MS so the
     *  controller never abandons work the worker is still on track to deliver
     *  (e.g. cold ai_enriched crawl+AI, which can take ~30–40s). */
    SEARCH_WAIT_MS: optionalInt('SEARCH_WAIT_MS', 50_000),
    /** Deadline (ms) an interactive search waits for its FIRST results before
     *  responding with whatever it has and letting the consumer finish in the
     *  background. SEARCH_WAIT_MS stays as the hard cap; this is the number that
     *  actually governs a user-facing request, because p99 should not be "as
     *  long as the slowest source takes". Overridable per request via `?wait=`. */
    SEARCH_FIRST_BYTE_MS: optionalInt('SEARCH_FIRST_BYTE_MS', 2_000),
    /** How long a phrase stays marked "exhausted" after a search ran to
     *  completion without filling the requested page. While marked, a short
     *  page is returned as-is instead of publishing the search again. */
    SEARCH_EXHAUSTED_TTL_SECONDS: optionalInt('SEARCH_EXHAUSTED_TTL_SECONDS', 6 * 3600),
    /** Max time (ms) a single worker task may run before the pool terminates it.
     *  Set high enough for cold ai_enriched enrichment to finish (and warm its
     *  caches) rather than being killed with its results discarded. */
    WORKER_TASK_TIMEOUT_MS: optionalInt('WORKER_TASK_TIMEOUT_MS', 45_000),
    /** Max time (ms) a task may wait in a worker pool's queue before it is failed.
     *  Unlike WORKER_TASK_TIMEOUT_MS this covers the time BEFORE a worker picks
     *  the task up, so a starved pool surfaces as a prompt `search:error` rather
     *  than stalling the caller past SEARCH_WAIT_MS. Kept well below it. 0 =
     *  wait indefinitely (not recommended). */
    QUEUE_WAIT_TIMEOUT_MS: optionalInt('QUEUE_WAIT_TIMEOUT_MS', 15_000),
    /** Maximum concurrent searches the engine will accept (0 = unlimited). */
    MAX_CONCURRENT_SEARCHES: optionalInt('MAX_CONCURRENT_SEARCHES', 10),
    /** Wall-clock cap (ms) on one run of the item pipeline, per page of results.
     *  The pipeline only ENRICHES items that are already complete, so a degraded
     *  dependency must never cost the caller the results themselves: at the cap,
     *  remaining stages are skipped and the items are returned as they stand.
     *  Kept well under ENGINE_TIMEOUT_MS so a request still gets raw results.
     *  0 disables the cap. */
    PIPELINE_BUDGET_MS: optionalInt('PIPELINE_BUDGET_MS', 8_000),
    /** Slice of PIPELINE_BUDGET_MS that stages doing *enrichment* may spend on
     *  the request path. Canonicalisation is a better display name, not the
     *  result itself, so it must not hold a user's response for the full
     *  pipeline budget: deterministic normalisation always runs (pure string
     *  work, microseconds) and only the AI fallback is gated by this. Items that
     *  overflow persist with their deterministic name and `needs_review`. */
    PIPELINE_SYNC_BUDGET_MS: optionalInt('PIPELINE_SYNC_BUDGET_MS', 1_200),

    // ── Canonicalisation ─────────────────────────────────────────────────
    /** Whether the canonical-name stage may fall back to AI at all. */
    CANONICAL_AI_ENABLED: optional('CANONICAL_AI_ENABLED', 'true') === 'true',
    /** Names per AI call. One call per batch, not per item — a page of 10 noisy
     *  titles is one request, and on ai_enriched sources that same call also
     *  returns the subcategory, replacing extract-type's per-item call. */
    CANONICAL_AI_BATCH: optionalInt('CANONICAL_AI_BATCH', 10),
    /** Below this canonical-name confidence an entity is flagged needs_review. */
    CANONICAL_REVIEW_THRESHOLD: optionalFloat('CANONICAL_REVIEW_THRESHOLD', 0.7),

    // ── Quality Model ────────────────────────────────────────────────────
    /** Named attribute-weight profile for the quality score: `default`,
     *  `accuracy_first` or `freshness_first` (see `quality/weights.ts`).
     *  Picking a profile re-weights the six attributes for the domain — a
     *  pricing feed cares far more about timeliness than a film catalogue. */
    QUALITY_PROFILE: optional('QUALITY_PROFILE', 'default'),

    // ── Cache ────────────────────────────────────────────────────────────
    /** TTL in seconds for phrase cache entries in Redis (default: 24 hours). */
    CACHE_TTL_SECONDS: optionalInt('CACHE_TTL_SECONDS', 86_400),
    /** Fallback freshness window (hours) for the page-crawl cache when a plugin
     *  declares no `refreshIntervalHours`. Crawling is by far the most expensive
     *  step on the ai_enriched path — a repeated search re-downloaded every page
     *  just to reproduce an AI-extraction cache hit. 0 disables the cache. */
    CRAWL_CACHE_DEFAULT_HOURS: optionalInt('CRAWL_CACHE_DEFAULT_HOURS', 12),
    /** Retention for the raw upstream archive, in days. 0 = keep forever
     *  (the default): raw pages are small and keeping them is the whole point,
     *  and a TTL index is far easier to add later than to remove. */
    RAW_RESULTS_TTL_DAYS: optionalInt('RAW_RESULTS_TTL_DAYS', 0),
    /** Whether the persist path archives raw upstream items at all. */
    RAW_ARCHIVE_ENABLED: optional('RAW_ARCHIVE_ENABLED', 'true') === 'true',
    // ── Plugins ────────────────────────────────────────────────────────
    /** Directory containing plugin YAML manifests (default: ./plugins). */
    PLUGINS_DIR: optional('PLUGINS_DIR', './plugins'),
    /** Enable hot-reloading of plugins on file change (default: true). */
    PLUGINS_HOT_RELOAD: optional('PLUGINS_HOT_RELOAD', 'true') === 'true',

    // ── RabbitMQ ───────────────────────────────────────────────────────
    /** AMQP connection string (default: amqp://localhost). */
    RABBITMQ_URL: optional('RABBITMQ_URL', 'amqp://localhost'),
    /** Queue name used to dispatch search tasks from API → Consumer. */
    RABBITMQ_SEARCH_QUEUE: optional('RABBITMQ_SEARCH_QUEUE', 'reev.search.requests'),
    /** Direct exchange used for the cross-process search event bus (Consumer → API). */
    RABBITMQ_EVENTS_EXCHANGE: optional('RABBITMQ_EVENTS_EXCHANGE', 'reev.search.events'),
    /** Prefetch count for the consumer (concurrent search tasks). */
    /** Concurrent search tasks per consumer process.
     *
     *  Each message is held un-ACKed until `search:complete`, so this is a hard
     *  cap on concurrent searches — at 4, the fifth user simply waited. It was
     *  low because workers churned (a fresh thread + connections per task).
     *
     *  Raising it is gated on WORKER POOL capacity, not on the consumer: each
     *  plugin's pool is sized by its endpoint count, so Google runs on a single
     *  thread. Admitting more concurrent searches than the pools can serve just
     *  converts queueing into `QUEUE_WAIT_TIMEOUT_MS` failures — measurably
     *  worse than waiting. Raise this together with pool sizing, not before. */
    RABBITMQ_PREFETCH: optionalInt('RABBITMQ_PREFETCH', 4),
    /** Number of successful parsed results after which the consumer ACKs (drops)
     *  the current search message so it is not re-consumed. 0 = disabled (wait for
     *  search:complete as before). */
    SEARCH_SUCCESS_ACK_LIMIT: optionalInt('SEARCH_SUCCESS_ACK_LIMIT', 0),

    // ── Entity refresher ───────────────────────────────────────────────
    /** Interval (ms) between refresher scheduling ticks. */
    REFRESHER_TICK_MS: optionalInt('REFRESHER_TICK_MS', 60_000),
    /** Max stale entities queued per tick. */
    REFRESHER_BATCH: optionalInt('REFRESHER_BATCH', 100),
    /** Entities refreshed concurrently within one tick. */
    REFRESHER_CONCURRENCY: optionalInt('REFRESHER_CONCURRENCY', 4),
    /** Refresh interval (hours) for plugins that declare no refreshIntervalHours. */
    REFRESHER_DEFAULT_INTERVAL_HOURS: optionalInt('REFRESHER_DEFAULT_INTERVAL_HOURS', 24),

    // ── Admin Portal ───────────────────────────────────────────────────
    /** Max connections in the admin portal's dedicated Mongo pool. Kept small so
     *  low-priority admin queries can never starve the client-facing pool
     *  (MONGO_POOL_SIZE) — a bulkhead around the hot search path. */
    ADMIN_MONGO_POOL_SIZE: optionalInt('ADMIN_MONGO_POOL_SIZE', 3),
    /** Server-selection timeout (ms) for the admin Mongo pool. Short so the portal
     *  fails fast to its bundled sample dataset when Mongo is unreachable. */
    ADMIN_MONGO_TIMEOUT_MS: optionalInt('ADMIN_MONGO_TIMEOUT_MS', 3_000),
    /** Idle connections in the admin pool are closed after this many ms, so a
     *  rarely-used portal holds no sockets open against the server. */
    ADMIN_MONGO_IDLE_MS: optionalInt('ADMIN_MONGO_IDLE_MS', 60_000),
});

export type AppConfig = typeof config;

logger.debug({ config: { ...config, AI_API_KEY: config.AI_API_KEY ? '***' : undefined } }, 'Configuration loaded');
