# Reev Engine — Architecture Overview

> High-level architecture of the Reev Engine search aggregation system:
> service interactions, data flows, concurrency model, and the Google API enrichment pipeline.

---

## System Context

Reev Engine is a search aggregation service split into **three processes** that share MongoDB, Redis and RabbitMQ:

| Process   | Entry                    | Role |
|-----------|--------------------------|------|
| API       | `src/api/index.ts`       | HTTP. Reads stored entities, publishes search tasks, waits on the event bus. Never runs the engine. |
| Consumer  | `src/consumer/index.ts`  | Consumes search tasks and runs `ReevEngine` (worker pools, plugins), persisting entities. Replies on the `reev.search.events` bus. |
| Refresher | `src/refresher/index.ts` | Finds stale entities and re-fetches them (detail endpoint, recrawl, or phrase re-search). Runs on a timer; the API never calls it and it consumes no queue. |

```
 HTTP client
     |  GET /api/search?q=...
     v
 +--------+  1. read page   +---------+
 |  API   |---------------->| MongoDB |<-----------------------------+
 +---+----+                 +---------+                               |
     | 2. short page?                                                  |
     |    subscribe, then publish          +--------------------+      |
     +----- reev.search.requests --------->|     Consumer       |------+ persist
     |                                     |  ReevEngine        |
     +<---- reev.search.events (saved/     |  WorkerPool/plugin |--> TMDB / Google / ...
             complete) ------------------- +---------+----------+
                                                     ^  search task, refresh:true
                                                     |  (phrase re-search strategy)
 +--------------------------+
 | Refresher (timer, no API |-- detail / recrawl --> sources
 |  link, no queue consumed)|-- persistBatch(refresh) --> MongoDB
 |  Redis lock              |
 |  refresher:leader        |
 +--------------------------+
```

Redis holds the phrase/crawl caches, the `search:exhausted:<key>` markers and the `refresher:leader` lock.

---

## Services & Their Interactions

### 1. Express API Layer

| Component            | Role                                                                  |
|----------------------|-----------------------------------------------------------------------|
| `server.ts`          | App factory — mounts middleware, routes, error handler                 |
| `context.ts`         | DI middleware — attaches `{ engine, dbService }` to `req.ctx`         |
| `search_controller`  | Orchestrates a search request end-to-end (see Request Lifecycle below)|
| `search.ts`          | Route definition: `GET /api/search` → `searchHandler`                 |

The API layer has **no direct dependency** on external services. It delegates all search work to the engine and all database reads to `DBService`.

---

### 2. ReevEngine (Orchestrator)

The central coordinator. It owns one `WorkerPool` per configured API and dispatches search tasks across them.

**Inputs:** search query from the controller.
**Outputs:** EventEmitter events (`search:started`, `search:result`, `search:error`, `search:complete`).

Responsibilities:
- Creates `WorkerPool` instances at startup (thread count = `min(endpoints, CPU cores)`)
- Builds a `WorkerTask` for every endpoint of every API
- Dispatches tasks to the appropriate pool → receives `TaskHandle` per task
- Tracks active searches and their handles in `Map<searchId, TaskHandle[]>`
- Emits lifecycle events as workers complete or fail
- `stopSearch(searchId)` — sends cooperative stop signals to all running workers.
  Reached from the API via a `stop` control message on the search queue; it is
  cooperative, so a worker mid-page finishes that page before noticing.

---

### 3. WorkerPool + Worker Threads

Each pool manages a fixed set of `Worker` threads running `api_processor.ts`. Tasks that arrive when all workers are busy are queued (FIFO).

```
WorkerPool
  │
  ├── Worker 1  ──▶  api_processor.ts  (receives WorkerTask via parentPort)
  ├── Worker 2  ──▶  api_processor.ts
  └── ...
  │
  └── Task Queue (FIFO, drains as workers free up)
```

**Communication protocol (main ↔ worker):**

| Direction      | Message                           | Purpose                              |
|----------------|-----------------------------------|--------------------------------------|
| Main → Worker  | `WorkerTask` (first message)      | Start processing an endpoint         |
| Main → Worker  | `{ type: 'stop' }`               | Cooperative cancellation signal      |
| Worker → Main  | `'completed successfully'`        | Task finished normally               |
| Worker → Main  | `{ err: string }`                 | Task failed                          |

---

### 4. ConnectionManager (Singleton)

Manages the lifecycle of **MongoDB** (Mongoose) and **Redis** connections. Initialised once at bootstrap; shared across the entire process.

```
ConnectionManager.getInstance()
   ├── initMongo()  →  mongoose.connect(MONGODB_URI, { maxPoolSize })
   ├── initRedis()  →  redis.createClient(REDIS_URL).connect()
   ├── getRedisClient()  →  shared RedisClientType
   └── shutdown()   →  disconnect both (Promise.allSettled)
```

**Consumers:**
- `DBService` — reads from MongoDB via Mongoose models
- `PhraseCache` — reads/writes Redis via the shared client
- `mongo_utils.saveResponse()` — writes to MongoDB via Mongoose
- `index.ts` — calls `init()` at startup and `shutdown()` on SIGINT/SIGTERM

---

### 5. DBService (Query Layer)

Read-only query interface for the API layer. Delegates connection management to `ConnectionManager`.

```
DBService
   ├── init()           →  ensures ConnectionManager is ready
   ├── searchItems()    →  regex search + pagination + sort + category filter
   └── getItemById()    →  single document lookup
```

Returns `PaginatedResponse<Entity>` with `{ items, total, page, pageSize, totalPages }`.

---

### 6. PhraseCache (Redis)

Prevents redundant API calls across searches. Each endpoint gets its own Redis key (`phrase_cache:{endPointId}`). Stores a `Map<phrase, { lastPageQueried, totalPages }>`.

```
Worker starts  →  getPhraseCache(query, endpoint)  →  Redis GET
   │                                                     │
   │  Cache hit: resume from lastPageQueried + 1         │
   │  Cache miss: start from page 1                      │
   ▼                                                     │
Pagination loop  →  after each save  →  update cache  →  Redis SET
```

---

### 7. AIService (Rate-Limited)

OpenAI-compatible chat completions API used **exclusively by the Google wrapper** to analyse crawled pages.

```
AIService
   ├── classifyAndExtract(params)
   │     ├── _classifyContent()   →  LLM call #1  →  CategoryKey
   │     └── _extractFields()     →  LLM call #2  →  { extractedData, aiContext }
   │
   └── TokenBucket rate limiter (burst: 10, refill: 3/sec)
         └── acquire() blocks until a token is available (FIFO queue)
```

**Not used by TMDB** (or any schema-mapped API). Only invoked when a wrapper's `parseResponse` needs AI enrichment.

---

## Data Flows

### Standard Flow (TMDB and similar schema-mapped APIs)

```
1. Controller dispatches search(query) to engine
2. Engine creates WorkerTask per endpoint, dispatches to pool
3. Worker thread receives task, dynamically imports wrapper module

4. EndPointHandler drives pagination loop:
   ┌──────────────────────────────────────────────────────┐
   │  handleRequestMethod(page, totalPages)               │
   │    │                                                 │
   │    ├── wrapper.search(endpoint, page)  → Axios GET   │
   │    │     └── External API responds with JSON         │
   │    │                                                 │
   │    ├── emit('data', response)                        │
   │    │     └── responseListener:                       │
   │    │           ├── wrapper.parseResponse(response)   │
   │    │           │     └── getSchemaData(item, mapper) │
   │    │           │           maps API fields → schema  │
   │    │           │                                     │
   │    │           ├── saveResponse(data, ...)            │
   │    │           │     ├── buildReevItem() per result   │
   │    │           │     ├── Model.insertMany() → MongoDB│
   │    │           │     └── update PhraseCache → Redis  │
   │    │           │                                     │
   │    │           └── emit('saved', nextPage, totalPages)
   │    │                                                 │
   │    └── (loop: 'saved' event re-triggers this method) │
   └──────────────────────────────────────────────────────┘

5. When page > totalPages or isAborted():
   └── emit('done')  →  worker posts 'completed'  →  pool callback

1a. Controller reads the requested page from the store first. If it holds
    `pageSize` items the response is returned immediately and NOTHING is
    published (`published:false`). Staleness is the refresher's job, not
    this endpoint's. See docs/design/0004-completeness-gated-search.md.
1b. A short page for a phrase marked exhausted (`search:exhausted:<key>`)
    is also returned as-is (`exhausted:true`, no publish).
2.  Otherwise: SUBSCRIBE to the bus channel, THEN publish a `depth:'full'`
    task with `targetCount = page * pageSize`. (The bus is at-most-once;
    publishing first drops a fast consumer's event and costs the whole wait.)
6.  On each `saved` event the controller re-reads the page (debounced) and
    stops waiting once it is full, on `complete`, or at the deadline.
    The engine stops paginating once it has saved `targetCount` items and
    flags `search:complete` as `truncated`.
7.  Controller re-reads the page from DBService (`hasMore`, no count).
8.  Response carries `partial` (deadline hit, page short), `published`,
    and `exhausted` (a CLEAN complete with a still-short page sets the marker).
9.  If the CLIENT disconnects first, the controller publishes a `stop`
    control message, which the consumer maps to engine.stopSearch(searchId).
```

### Google Flow (with crawl + AI enrichment)

Google search results are URLs, not structured data. Each result goes through an **extra enrichment pipeline** before saving:

```
4. EndPointHandler drives pagination (same loop as above)
   │
   └── responseListener:
         │
         ├── wrapper.parseResponse(response)
         │     └── parseGoogleResponseWithCrawl():
         │
         │     ┌─────────────────────────────────────────────────┐
         │     │  _batchCrawl(items, concurrency=5)              │
         │     │                                                 │
         │     │  For each batch of 5 items (Promise.all):       │
         │     │    ┌──────────────────────────────────────────┐ │
         │     │    │  crawlAndAnalysePage(item):               │ │
         │     │    │                                           │ │
         │     │    │  Step A: PageCrawler.crawl(url)           │ │
         │     │    │    ├── Axios GET (fetch full page HTML)   │ │
         │     │    │    ├── Cheerio parse                      │ │
         │     │    │    ├── Strip non-content (scripts, nav,   │ │
         │     │    │    │   footer, ads, cookie banners)       │ │
         │     │    │    ├── Extract OG tags, meta description  │ │
         │     │    │    └── Truncate to 8000 chars             │ │
         │     │    │         → { text, meta }                  │ │
         │     │    │                                           │ │
         │     │    │  Step B: AIService.classifyAndExtract()   │ │
         │     │    │    ├── [rate-limited: TokenBucket.acquire] │ │
         │     │    │    ├── LLM Call #1: Classify              │ │
         │     │    │    │   "What category is this page?"      │ │
         │     │    │    │   → CategoryKey (one of 43 types)    │ │
         │     │    │    │                                      │ │
         │     │    │    ├── [rate-limited: TokenBucket.acquire] │ │
         │     │    │    ├── LLM Call #2: Extract               │ │
         │     │    │    │   "Extract {category} fields from    │ │
         │     │    │    │    this page text"                   │ │
         │     │    │    │   → { extractedData, aiContext }     │ │
         │     │    │    │                                      │ │
         │     │    │    └── Sanitize + validate AI output      │ │
         │     │    │                                           │ │
         │     │    │  Step C: Enrich result                    │ │
         │     │    │    ├── Attach _classifiedCategory         │ │
         │     │    │    ├── Attach _extractedData              │ │
         │     │    │    ├── Attach _aiContext                  │ │
         │     │    │    └── Fallback: OG image from crawl      │ │
         │     │    └──────────────────────────────────────────┘ │
         │     └─────────────────────────────────────────────────┘
         │
         ├── saveResponse(enrichedData, ...)
         │     └── buildReevItem() detects _extractedData:
         │           ├── Uses AI-classified category (not config)
         │           ├── Computes the six quality attributes (0–100 each):
         │           │     accuracy, completeness, timeliness,
         │           │     consistency, validity, reliability
         │           │     → overall = weighted blend
         │           │     → trustScore = overall / 10 (legacy column)
         │           ├── Preserves the source's provenance tier; sets enriched
         │           └── Stores _aiContext alongside schema data
         │
         └── emit('saved', nextPage, totalPages)  →  loop continues
```

### Key differences: Google vs TMDB

| Aspect              | TMDB (schema-mapped)                          | Google (AI-enriched)                                |
|---------------------|-----------------------------------------------|-----------------------------------------------------|
| Response format     | Structured JSON (movies, TV, people)          | Search result links (title, snippet, URL)           |
| Data extraction     | `getSchemaData()` — field mapping via config  | PageCrawler + AIService — crawl page, LLM extract   |
| Category            | Fixed from `api_categories.ts` config         | Dynamically classified by AI (43 possible types)    |
| Quality score       | Same six-attribute model                      | Same six-attribute model; `aiEnriched` raises the source baseline |
| External calls/item | 1 (API search)                                | 1 (API search) + 1 (page crawl) + 2 (LLM calls)    |
| Rate limiting       | None needed (API pagination only)             | TokenBucket on AI calls (burst=10, refill=3/sec)    |
| Concurrency         | Sequential pages                              | 5 pages crawled concurrently per batch              |

---

## Cooperative Cancellation

Workers save as much data as possible during pagination. Once the HTTP response is sent to the client, the controller signals all workers to stop.

```
Timeline:
─────────────────────────────────────────────────────────────────────▶ time

Controller:
  subscribe ─ publish ─ wait (deadline) ─ query DB ─ res.json() ─ publishStop()
                                                       │
Engine:                                                │
  workers paginating... saving... saving...            │
                                                       ▼
                                          ┌───────────────────────┐
                                          │ postMessage('stop')   │
                                          │ to each running worker│
                                          └───────────────────────┘
                                                       │
Workers:                                               ▼
  ...page 3... save ──── page 4... save ──── isAborted()=true ──── emit('done')
                                              ▲
                                              │ finishes current page,
                                              │ stops before next API call
```

The stop signal is **cooperative** — workers finish saving whatever page they're currently processing, then exit cleanly. No data is lost mid-save.

---

## External Service Dependencies

| Service           | Protocol | Used By                          | Purpose                                    |
|-------------------|----------|----------------------------------|--------------------------------------------|
| MongoDB           | TCP      | `mongo_utils`, `DBService`       | Persistent storage for all search results  |
| Redis             | TCP      | `PhraseCache`                    | Cache to avoid re-querying same phrases    |
| TMDB API          | HTTPS    | `Tmdb` wrapper                   | Movie, TV show, people search              |
| Google Custom Search | HTTPS | `Google` wrapper                 | Web search across all domains              |
| OpenAI-compatible | HTTPS    | `AIService` (via Google wrapper) | Content classification + field extraction  |

---

## Startup & Shutdown Sequence

### Startup
API (`src/api/index.ts`): connections → `DBService` → RabbitMQ + event bus → `createApp` → `listen`.

Consumer (`src/consumer/index.ts`): connections → `DBService` → `ReevEngine.init()` (worker pools) → RabbitMQ + event bus →
purge the search queue → consume tasks.

Refresher (`src/refresher/index.ts`): connections → `DBService` (registers the model) → `PluginRegistry.loadAll()` →
RabbitMQ (publish only, for phrase re-search tasks) → start the tick loop.

### Shutdown (SIGINT / SIGTERM)
```
1. engine.shutdown()                         →  close all worker pools
2. connectionManager.shutdown()              →  disconnect MongoDB + Redis
3. process.exit(0)
```

---

## Schema & Data Model

All results — regardless of source — are normalised into a single `Entity`
document. The collection stores **entities, not sightings**: a re-sighting is
recognised by its `identityKeys` and merges names into the existing record
rather than inserting a second one (see `commons/entity/entity_repository.ts`).

```
entities collection
┌──────────────────────────────────────────────────────────┐
│  id: string           (deterministic, from _idProps)     │
│  category: string     (e.g. 'movie', 'person', 'google')│
│  sourceName: string   (e.g. 'tmdb', 'google_cse')       │
│  sourceUrl: string    (API base URL)                     │
│  sourceEndpoint: string (e.g. 'searchMovie')             │
│  searchPhrase: string (original query)                   │
│  trustScore: number   (0–10, DERIVED from quality.overall)│
│  trustTier: string    (source provenance, e.g. 'paid_official') │
│  enriched: boolean    (AI extraction produced the fields)│
│  quality: {                                              │
│    accuracy, completeness, timeliness,                   │
│    consistency, validity, reliability,   (0–100 each)    │
│    overall,            (weighted blend, 0–100)           │
│    factors: Mixed,     (raw inputs, for explainability)  │
│    version, computedAt                                   │
│  }                                                       │
│  review: {                                               │
│    state: unreviewed | approved | rejected | edited,      │
│    reviewedBy, reviewerRole, reviewerConfidence,          │
│    reviewedAt, notes                                     │
│  }                                                       │
│  fetchedAt: Date      (drives the Timeliness attribute)  │
│  lastSeenAt: Date     (bumped on a re-sighting)          │
│  itemInfo: Mixed      (category-specific schema fields)  │
│                                                          │
│  ── core entity fields ──                                │
│  name, description, imageUrl, url                        │
│      the source-agnostic projection of itemInfo: with    │
│      these four a UI renders an item from ANY source     │
│      without knowing its category or plugin              │
│                                                          │
│  ── identity ──                                          │
│  canonicalName: string   ('Apple iPhone 17 Pro Max')     │
│  canonicalKey: string    (normaliseKey(canonicalName))   │
│  canonicalNameConfidence: number  (0–1)                  │
│  aliases: string[]       (every observed name)           │
│  identityKeys: string[]  (multikey index; INTERNAL —     │
│      projected out of client responses)                  │
│  searchPhraseKey: string (normalised; exact-match read)  │
└──────────────────────────────────────────────────────────┘

Alongside it, `searchresultitems` archives each upstream item **verbatim**, so a
better extractor can be re-run over historical results without re-querying (and
re-paying for) every source. Written fire-and-forget off the request path; its
unique `rawHash` makes a replayed page idempotent.
```

### Quality model

Results are ranked by `quality.overall`, not insertion order. Six attributes
are computed independently so a score can be explained ("complete and valid,
but three weeks stale and single-sourced") rather than being one opaque number:

```
Overall = 0.30 Accuracy + 0.20 Completeness + 0.15 Timeliness
        + 0.15 Consistency + 0.10 Validity  + 0.10 Reliability

Accuracy = 0.30 SourceTrust + 0.25 Consensus + 0.20 HumanVerification
         + 0.15 ExtractionConfidence + 0.10 HistoricalAccuracy
```

Factors with no evidence — an unreviewed record, a single source, a
deterministic source that ran no AI extraction — are **dropped and the
remaining weights renormalised**, never scored as zero. Otherwise every
auto-ingested record would be capped near the bottom of the range and the score
would stop discriminating.

Weights live in `commons/quality/weights.ts` and are selected by the
`QUALITY_PROFILE` env var (`default`, `accuracy_first`, `freshness_first`).

**Consensus** is resolved in a second pass. A worker only ever sees one
endpoint's results, so it writes `consensus: null`; once every source in a
search has reported, the engine groups records by normalised name, measures
authority-weighted agreement, and re-scores the corroborated ones from their own
stored `quality.factors` — one bulk write, no re-fetching. See
`commons/quality/consensus.ts` and `apply_consensus.ts`.

**Human review** enters through the admin portal's preview flow: an operator
runs a search with `save: false`, inspects the live results, and saves the ones
they accept — the save *is* the approval. Saving re-scores the record with the
verification factor populated, so approval visibly raises its accuracy.

43 category sub-schemas define the shape of `itemInfo` (Movie, TVShow, Person, Place, etc.). The `SchemaRegistry` maps each `CategoryKey` to its Mongoose schema and description.
