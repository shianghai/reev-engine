/**
 * Application-wide constants.
 *
 * Extracted from inline magic numbers so they're easy to find, tune, and test.
 */

// ─── Search ──────────────────────────────────────────────────────────────────

/** Maximum allowed length for a sanitised search query. */
export const MAX_QUERY_LENGTH = 500;

/** Maximum page size a client can request from the search API. */
export const MAX_PAGE_SIZE = 100;

/** Default page size if the client doesn't specify one. */
export const DEFAULT_PAGE_SIZE = 20;

// ─── Google Crawl ────────────────────────────────────────────────────────────

/** Max concurrent page crawls per Google search response batch. */
export const GOOGLE_CRAWL_CONCURRENCY = 5;

/** Max characters of page text sent to the AI for classification. */
export const AI_CLASSIFY_TEXT_LIMIT = 3_000;

/** Max characters of page text kept by PageCrawler. */
export const PAGE_CRAWLER_MAX_TEXT_LENGTH = 8_000;

// ─── Retry ───────────────────────────────────────────────────────────────────

/** Default maximum retries for `retryWithBackoff`. */
export const DEFAULT_MAX_RETRIES = 5;

/** Default base delay (ms) for exponential backoff. */
export const DEFAULT_BASE_DELAY_MS = 1_000;

/** Retries for one upstream page fetch on the live/paginated path. Deliberately
 *  lower than `DEFAULT_MAX_RETRIES`: a direct search is a request the caller is
 *  waiting on, so it must fail well inside `SEARCH_WAIT_MS`. */
export const PORTION_FETCH_RETRIES = 2;

/** Base backoff (ms) for `PORTION_FETCH_RETRIES`. */
export const PORTION_FETCH_BASE_DELAY_MS = 400;

// ─── Entities ────────────────────────────────────────────────────────────────

/**
 * Mongoose model name for the entity collection. Mongoose pluralises it to the
 * `entities` collection.
 *
 * Formerly `reevitems`. Centralised here because the name was hard-coded at five
 * independent call sites, each doing its own get-or-register.
 */
export const ENTITY_MODEL = 'entities';

/** The physical collection name, for the admin portal's strict:false connection. */
export const ENTITY_COLLECTION = 'entities';

/** Model + collection for the verbatim raw upstream archive. */
export const RAW_RESULT_MODEL = 'searchresultitem';
export const RAW_RESULT_COLLECTION = 'searchresultitems';

// ─── Worker Pool ─────────────────────────────────────────────────────────────

/** Maximum times a worker will be automatically respawned after a crash. */
export const MAX_WORKER_RESPAWNS = 3;

// NOTE: the worker task timeout is configurable and lives in `config.ts`
// (`config.WORKER_TASK_TIMEOUT_MS`); worker_pool reads it from there.
