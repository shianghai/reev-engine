# Reev Engine — Codebase Documentation (AI Reference)

> **Purpose**: This document describes the full architecture, file structure, data flow, conventions, and extension points of the `reev-engine` project so that an AI assistant can add features accurately.

---

## 1. Project Overview

**Reev Engine** is a strict-mode TypeScript, Node.js (ES Modules) multi-threaded search aggregation engine with an HTTP API layer. It queries multiple external APIs (TMDB, Google Custom Search, etc.) in parallel using worker threads, normalises the results into a unified schema, enriches them via AI (OpenAI-compatible), and persists them to MongoDB. An Express-based REST API accepts search requests, dispatches them to the engine, and returns results from the database. A Redis-backed phrase cache prevents redundant API calls across runs.

### Key Characteristics

| Attribute          | Detail                                                                 |
|--------------------|------------------------------------------------------------------------|
| Language           | TypeScript 5.5 (strict mode, all strict checks enabled)               |
| Runtime            | Node.js (ES Modules — `"type": "module"`)                             |
| Module             | `Node16` / `NodeNext` resolution, ES2022 target                       |
| API Framework      | Express v5.2                                                           |
| Concurrency Model  | `node:worker_threads` via a typed `WorkerPool` class                   |
| Database           | MongoDB via Mongoose v7                                                |
| Cache              | Redis via node-redis v4, managed by `ConnectionManager` singleton      |
| HTTP Client        | Axios v1.3 with exponential backoff + jitter                           |
| AI Service         | OpenAI-compatible chat completions (token-bucket rate-limited)         |
| Logging            | pino + pino-pretty (structured JSON logging)                           |
| Testing            | vitest v4 + supertest                                                  |
| Dev Runner         | tsx (watch mode)                                                       |
| Config             | dotenv — see `.env.example`                                            |
| Entry Points       | `src/api/index.ts`, `src/consumer/index.ts`, `src/refresher/index.ts` → `dist/**` |

### Scripts

| Script                     | Description |
|----------------------------|-------------|
| `npm run dev`              | API + consumer + refresher with hot reload (`npm-run-all --parallel`) |
| `npm run dev:api` / `dev:consumer` / `dev:refresher` | One process |
| `npm run build`            | `prebuild` (roadmap gate) then `tsc` to `dist/` |
| `npm run start:api` / `start:consumer` / `start:refresher` | Production, from `dist/` |
| `npm run check:roadmap`    | Roadmap gate + docs lint (see the workflow in `docs/roadmap/ROADMAP.md`) |
| `npm run lint` / `typecheck` / `test` | ESLint, `tsc --noEmit`, vitest |

-----------------|--------------------------|------------------------------------|
| `npm run build` | `tsc`                    | Compile to `dist/`                 |
| `npm run dev`   | `tsx watch src/index.ts` | Development with hot-reload        |
| `npm start`     | `node dist/index.js`     | Production                         |
| `npm test`      | `vitest run`             | Run all tests                      |
| `npm run test:watch` | `vitest`            | Watch mode tests                   |

---

## 2. Directory Structure

```
src/
├── index.ts                              # Entry point — bootstrap ConnectionManager, server, engine
│
├── api/                                  # HTTP API layer (Express)
│   ├── server.ts                         # Express app factory — createApp(ctx: AppContext)
│   ├── middleware/
│   │   └── context.ts                    # Typed DI middleware (req.ctx: AppContext)
│   ├── routes/
│   │   └── search.ts                     # GET /api/search route
│   └── controllers/
│       └── search_controller.ts          # Event-driven search handler with input sanitization
│
├── engine/
│   └── reev_engine.ts                    # ReevEngine — manages worker pools, dispatches searches
│
├── classes/                              # Core reusable classes
│   ├── api_wrapper.ts                    # Abstract ApiWrapper — typed contract for all API wrappers
│   ├── base_api.ts                       # BaseApi — axios HTTP wrapper base class
│   ├── end_point_handler.ts              # EndPointHandler — EventEmitter driving paginated API calls
│   ├── page_crawler.ts                   # PageCrawler — fetches web pages, extracts text/meta for AI
│   ├── phrase_cache.ts                   # PhraseCache — Redis-backed phrase cache (accepts shared client)
│   └── worker_pool.ts                    # WorkerPool — manages a pool of worker threads
│
├── data/
│   └── api_categories.ts                 # APICategories — API registry config array
│
├── processors/
│   └── api_processor.ts                  # Worker thread script — receives task, calls ApiWrapper, saves results
│
├── schemas/
│   ├── schema_registry.ts                # Schema registry — maps CategoryKey → Mongoose schema, description, label, domain, subcategories
│   ├── entity_schema.ts                  # EntitySchema — unified entity stored in `entities` collection
│   ├── search_result_item_schema.ts      # SearchResultItemSchema — verbatim raw upstream archive
│   └── categories/                       # Domain-split Mongoose sub-schemas (43 total)
│       ├── index.ts                      # Barrel re-export of all category schemas
│       ├── entertainment.schemas.ts      # Movie, TVShow, Music, Podcast, VideoGame, Book, Anime
│       ├── people.schemas.ts             # Person, Athlete
│       ├── places.schemas.ts             # Place, Country, TouristAttraction
│       ├── organizations.schemas.ts      # Organization, GovernmentEntity
│       ├── commerce.schemas.ts           # Product, FashionItem, Stock, Cryptocurrency
│       ├── food.schemas.ts               # Recipe, Restaurant
│       ├── media.schemas.ts              # NewsArticle, SocialMediaProfile, SocialMediaPost, Artwork
│       ├── education.schemas.ts          # Course, AcademicPaper
│       ├── health.schemas.ts             # MedicalCondition, Drug
│       ├── events.schemas.ts             # Event, SportEvent
│       ├── science.schemas.ts            # Animal, Plant, ChemicalElement, Weather
│       ├── tech.schemas.ts               # Software, Hardware
│       ├── services.schemas.ts           # Vehicle, RealEstate, JobListing, Hotel, Flight
│       ├── legal.schemas.ts              # LegalDocument
│       └── web.schemas.ts                # Google (fallback)
│
├── services/
│   ├── ai_service.ts                     # AIService — content classification + field extraction (rate-limited)
│   ├── connection_manager.ts             # ConnectionManager singleton — MongoDB + Redis lifecycle
│   └── db_service.ts                     # DBService — query entities collection for the API layer
│
├── types/                                # Shared TypeScript interfaces (no runtime code)
│   ├── index.ts                          # Barrel re-export
│   ├── ai.ts                             # CategoryKey, AIContext, AIServiceOptions, ClassifyAndExtractParams
│   ├── config.ts                         # TrustScoreConfig, SchemaMapperEntry, ApiConfig, Category
│   ├── engine.ts                         # SearchStatus, WorkerTask, DbItemProps, ParsedApiResponse
│   └── wrappers.ts                       # TmdbSearchResponse, TmdbMovie, TmdbTvShow, TmdbPerson
│
├── utils/
│   ├── axios_utils.ts                    # retryWithBackoff() — exponential backoff with jitter
│   ├── logger.ts                         # pino singleton logger
│   ├── mongo_utils.ts                    # buildReevItem(), buildReevDocuments(), saveResponse(), etc.
│   ├── ../entity/normalize_name.ts       # deterministic canonical-name rules (no AI)
│   ├── ../entity/identity.ts             # identity keys — what "the same entity" means
│   ├── ../entity/entity_repository.ts    # persistBatch() — dedupe on write, names-only update
│   └── ../entity/raw_archive.ts          # archiveRawResults() — verbatim upstream archive
│   ├── rate_limiter.ts                   # TokenBucket — generic token-bucket rate limiter
│   ├── sanitize.ts                       # sanitizeSearchQuery() — input sanitization at API boundary
│   └── schema_utils.ts                   # getSchemaData() — maps API response fields via schemaMapper
│
└── wrappers/                             # API-specific wrapper modules (one folder per provider)
    ├── google/
    │   └── google.ts                     # Google Custom Search wrapper + page crawl + AI enrichment
    └── movies/
        └── tmdb/
            └── tmdb.ts                   # TMDB wrapper (movie, TV, people search)
```

---

## 3. Architecture & Data Flow

### 3.1 High-Level Flow

```
HTTP Client
  │
  └── GET /api/search?q=<query>&page=1&pageSize=20
        │
        ├── search_controller.ts
        │     ├── sanitizeSearchQuery(q)         # strip control chars, limit length
        │     ├── engine.search(query)            # dispatch to workers → TaskHandle[]
        │     ├── awaitSearchComplete(engine)     # event-driven wait (configurable timeout)
        │     ├── dbService.searchItems(...)      # query MongoDB for saved results
        │     ├── res.json(results)               # send response to client
        │     └── engine.stopSearch(searchId)     # signal all workers to stop paginating
        │
        ├── reev_engine.ts
        │     ├── creates WorkerTask per endpoint
        │     ├── dispatches to WorkerPool, collects TaskHandle[]
        │     └── stopSearch() → iterates handles, calls handle.stop()
        │
        ├── worker_pool.ts → api_processor.ts (worker thread)
        │     ├── imports ApiWrapper (Google, Tmdb)
        │     ├── wrapper.search(endpointName, page)
        │     ├── wrapper.parseResponse(response)     # Google: crawl + AI enrich
        │     ├── saveResponse(data, ...)              # persist to MongoDB
        │     ├── wrapper.getNextPage(response)        # paginate (next page via 'saved' event)
        │     └── checks isAborted() before each page  # cooperative stop
        │
        └── Response { searchId, query, totalTasks, errorCount, results }
```

### 3.2 ApiWrapper Hierarchy

```
BaseApi (axios HTTP wrapper)
  └── ApiWrapper (abstract — typed contract)
        ├── Google (search + crawl + AI enrichment)
        └── Tmdb (movie / TV / people search)
```

All wrappers implement:
- `search(endpointName, page)` → `AxiosResponse`
- `parseResponse(response, schemaMapper?)` → `ParsedApiResponse`
- `handleError(error)` → `void`
- `getTotalPages(response)` → `number`
- `getCurrentPage(response)` → `number`
- `getNextPage(response)` → `number`

No string-based dynamic dispatch. `EndPointHandler` accepts an `ApiWrapper` instance directly.

### 3.3 Worker Pool & Task Lifecycle

```
WorkerPool
  ├── runTask(task) → TaskHandle { stop() }
  │     ├── worker idle → dispatch immediately, return handle
  │     └── all busy  → enqueue (FIFO), return handle
  │
  ├── TaskHandle.stop()
  │     ├── running → worker.postMessage({ type: 'stop' })
  │     └── queued  → set stopped=true, fire callback('stopped')
  │
  └── 'done' event → emitted when all tasks finished & all workers free
```

Workers use `AsyncResource` for proper async context propagation. Symbol-based private keys (`kTaskInfo`, `kWorkerFreedEvent`) prevent property collisions.

### 3.4 Connection Management

```
ConnectionManager (singleton)
  ├── init()           # called once at bootstrap
  │   ├── initMongo()  # mongoose.connect(MONGODB_URI)
  │   └── initRedis()  # redis.createClient(REDIS_URL).connect()
  ├── getRedisClient() → RedisClientType
  ├── shutdown()       # graceful disconnect (Promise.allSettled)
  └── isMongoReady / isRedisReady
```

`PhraseCache` accepts an optional external Redis client from ConnectionManager — shared connections rather than one per endpoint.

### 3.5 Dependency Injection

Express middleware attaches a typed `AppContext` to every request:

```typescript
interface AppContext {
    engine: ReevEngine;
    dbService: DBService;
}
// Accessed as req.ctx.engine, req.ctx.dbService (compile-time safe)
```

### 3.6 Cooperative Cancellation (Stop-Signal Mechanism)

When the HTTP response is sent, the controller signals all workers to stop paginating.
Workers save as much data as possible (full pagination) until the stop signal arrives.

```
search_controller.ts
  └── res.json()                             # response sent to client
  └── engine.stopSearch(searchId)
        └── for each TaskHandle:
              ├── running worker → worker.postMessage({ type: 'stop' })
              └── queued task   → mark stopped, fire callback('stopped')

api_processor.ts (worker thread)
  └── parentPort.on('message', msg)
        └── if msg.type === 'stop' → stopped = true

EndPointHandler
  └── isAborted = () => stopped
        ├── checked at top of handleRequestMethod()   (before API call)
        └── checked in savedListener()                (before next page)
        → if true: emit 'done', stop pagination gracefully
```

**Key interfaces:**

```typescript
// Returned by WorkerPool.runTask()
interface TaskHandle {
    stop(): void;  // sends { type: 'stop' } to running worker or cancels queued task
}

// EndPointHandler constructor accepts optional abort callback
new EndPointHandler(wrapper, endpointName, responseListener?, doneListener?, isAborted?: () => boolean)

// ReevEngine tracks handles per search
engine.stopSearch(searchId: string): void
```

**Design rationale:** Workers continue paginating and saving results until explicitly told to stop. This maximises data collection while ensuring workers don't run indefinitely after the client has received their response.

### 3.7 AI Enrichment Pipeline (Google only)

```
searchGoogle(page)
  └── parseGoogleResponseWithCrawl(response)
        └── _batchCrawl(items, concurrency=5)
              └── crawlAndAnalysePage(item)
                    ├── pageCrawler.crawl(url)           # fetch + cheerio extraction
                    └── aiService.classifyAndExtract()   # rate-limited via TokenBucket
                          ├── _classifyContent() → CategoryKey  # 1st API call
                          └── _extractFields() → { extractedData, aiContext }  # 2nd API call
```

Rate limiting: `TokenBucket` with configurable burst (default 10) and refill rate (default 3/sec) prevents overwhelming the OpenAI API during concurrent crawling.

### 3.8 Quality Score Computation

Six attributes, each 0–100, computed independently and combined into one
`overall` that results are ranked by. Lives in `commons/quality/`.

```typescript
computeQuality(factors):
  Overall = 0.30 Accuracy + 0.20 Completeness + 0.15 Timeliness
          + 0.15 Consistency + 0.10 Validity  + 0.10 Reliability

  Accuracy    = 0.30 SourceTrust + 0.25 Consensus + 0.20 HumanVerification
              + 0.15 ExtractionConfidence + 0.10 HistoricalAccuracy
  Completeness= 0.7 requiredFieldRatio + 0.3 optionalFieldRatio
  Timeliness  = 100 * 0.5 ^ (ageHours / source.refreshIntervalHours)
  Consistency = 0.6 crossSourceAgreement + 0.4 internalRuleCompliance
  Validity    = rulesPassed / rulesTotal   (any hard failure → 0)
  Reliability = source.reliability, discounted by observed failure rate

  trustScore  = overall / 10             // legacy 0–10 column
```

Unavailable factors are **dropped and the remaining weights renormalised**
(`weightedAverage` in `quality/weights.ts`), never counted as zero — an
unreviewed, single-sourced record must not be floored.

| File | Role |
|---|---|
| `quality/compute_quality.ts` | Orchestrator (pure); `factorsFromExplain` rebuilds inputs for re-scoring |
| `quality/scorers/*.ts` | One file per attribute |
| `quality/weights.ts` | All weights + `weightedAverage` renormalisation |
| `quality/tier_defaults.ts` | `TrustTier` → source profile defaults |
| `quality/signals.ts` | Record payload → completeness / validity / internal-consistency signals |
| `quality/consensus.ts` | Cross-source agreement within one search run |
| `quality/apply_consensus.ts` | The second pass — in-memory and bulk-write variants |
| `quality/review.ts` | Human review → accuracy boost |

---

## 4. Key Types

### `ApiConfig` (config.ts)
```typescript
interface ApiConfig {
    name: string;
    apiKey: string;
    baseUrl: string;
    _idProps: string[];
    modulePath: string;
    trustScore: TrustScoreConfig;
    endPointNames: string[];
    schemaMapper: SchemaMapperEntry[];
}
```

### `WorkerTask` (config.ts)
```typescript
interface WorkerTask {
    categoryName: string;
    apiName: string;
    modulePath: string;
    endPointName: string;
    apiKey: string;
    baseUrl: string;
    query: string;
    _idProps: string[];
    schemaMapper: SchemaMapperEntry[];
    trustScore: TrustScoreConfig;
}
```

### `TaskHandle` (worker_pool.ts)
```typescript
interface TaskHandle {
    stop(): void;  // cooperative cancellation — stops running or queued task
}
```

### `CategoryKey` (ai.ts)
Union of 43 string literals: `'movie' | 'tv_show' | ... | 'google'`

---

## 5. Environment Variables

See `.env.example` for the full list:

| Variable                     | Required | Default                     | Description                          |
|------------------------------|----------|-----------------------------|--------------------------------------|
| `MONGODB_URI`                | Yes      | —                           | MongoDB connection string            |
| `REDIS_URL`                  | No       | `redis://localhost:6379`    | Redis connection URL                 |
| `TMDB_API_KEY`               | Yes      | —                           | TMDB API key                         |
| `GOOGLE_API_KEY`             | Yes      | —                           | Google Custom Search API key         |
| `GOOGLE_CX_ID`              | Yes      | —                           | Google Custom Search engine ID       |
| `AI_API_KEY`                 | No       | —                           | OpenAI-compatible API key            |
| `AI_BASE_URL`                | No       | `https://api.openai.com/v1` | AI API base URL                      |
| `AI_MODEL`                   | No       | `gpt-4o-mini`               | AI model identifier                  |
| `AI_RATE_LIMIT_BURST`        | No       | `10`                        | Token bucket burst capacity          |
| `AI_RATE_LIMIT_REFILL_RATE`  | No       | `3`                         | Tokens refilled per second           |
| `PORT`                       | No       | `3000`                      | HTTP server port                     |
| `ENGINE_TIMEOUT_MS`          | No       | `15000`                     | Max wait for search completion (ms)  |

---

## 6. Testing

Tests use **vitest** and are co-located alongside source files or in `__tests__/` directories.

### Test Files

| File                                       | Type        | Coverage                                                                       |
|--------------------------------------------|-------------|--------------------------------------------------------------------------------|
| `utils/sanitize.test.ts`                   | Unit        | `sanitizeSearchQuery()` — 7 tests                                              |
| `utils/schema_utils.test.ts`               | Unit        | `getSchemaData()` — 6 tests                                                    |
| `utils/axios_utils.test.ts`                | Unit        | `retryWithBackoff()` — 4 tests                                                 |
| `utils/rate_limiter.test.ts`               | Unit        | `TokenBucket` — 8 tests                                                        |
| `utils/mongo_utils.test.ts`                | Unit        | `buildReevItem`, `buildReevDocuments`, `constructId`, `destructId` — 19        |
| `quality/__tests__/*.test.ts`              | Unit        | Scorers, orchestrator, signals, consensus, consensus application — 107         |
| `api/__tests__/search.integration.test.ts` | Integration | Express routes (supertest) — 10 tests                                          |

Run: `npm test` (48 tests total)

---

## 7. Extension Points

### Adding a New API (plugin)

Sources are config-driven plugins, not code. See [PLUGINS.md](PLUGINS.md).

1. Create `plugins/<name>/plugin.yaml` (auth, endpoints, `schemaMapper`, `trustScore`).
2. Point each endpoint's `category` at a built-in schema (or `inferenced` for AI classification).
3. Optional: add a `detail` block so the entity refresher can re-fetch a single record.
4. Optional: a custom `transformer` module for non-standard responses.
5. The loader validates the manifest (`manifest_validator.ts`); hot reload applies it without a restart.

### Adding a New Category Schema

1. Add Mongoose schema in the appropriate domain file under `src/schemas/categories/`
2. Export from `src/schemas/categories/index.ts`
3. Add entry in `schema_registry.ts` with `description`, `label`, `domain` and
   `subcategories` — the registry is the single source of truth for the
   `/api/categories` listing, so nothing else needs updating
4. Add key to `CategoryKey` union in `types/ai.ts`

---

## 8. Build & Production

```bash
npm run build          # tsc → dist/
npm start              # node dist/index.js
```

Output: `dist/` with `.js` + `.d.ts` files. TypeScript strict mode ensures all null checks, unused variables, and implicit any are caught at compile time.
