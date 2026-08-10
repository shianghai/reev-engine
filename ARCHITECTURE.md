# Reev Engine — Architecture Overview

> High-level architecture of the Reev Engine search aggregation system:
> service interactions, data flows, concurrency model, and the Google API enrichment pipeline.

---

## System Context

Reev Engine is a multi-threaded search aggregation service. An HTTP client sends a search query; the engine fans it out across multiple external APIs in parallel, normalises and persists every result to MongoDB, then returns whatever has been collected within a timeout window.

```
                          ┌─────────────┐
                          │ HTTP Client │
                          └──────┬──────┘
                                 │  GET /api/search?q=...
                                 ▼
                        ┌─────────────────┐
                        │  Express v5 API │
                        │  (search_controller)
                        └────────┬────────┘
                                 │
          ┌──────────────────────┼──────────────────────┐
          │                      │                      │
          ▼                      ▼                      ▼
   ┌─────────────┐       ┌─────────────┐       ┌─────────────┐
   │  ReevEngine │       │  DBService  │       │  Connection │
   │  (orchestrator)     │  (query layer)      │  Manager    │
   └──────┬──────┘       └──────┬──────┘       │  (singleton)│
          │                     │               └──┬──────┬──┘
          │                     │  Mongoose         │      │
          │                     ▼                   │      │
          │              ┌────────────┐             │      │
          │              │  MongoDB   │◄────────────┘      │
          │              └────────────┘                    │
          │                                                │
          │              ┌────────────┐                    │
          │              │   Redis    │◄───────────────────┘
          │              └────────────┘
          │
          │  dispatches WorkerTask per endpoint
          ▼
   ┌──────────────┐      ┌──────────────┐
   │  WorkerPool  │─────▶│  WorkerPool  │   ... (one pool per API)
   │  (TMDB)      │      │  (Google)    │
   └──────┬───────┘      └──────┬───────┘
          │                     │
          ▼                     ▼
   ┌──────────────┐      ┌──────────────┐
   │ Worker Thread│      │ Worker Thread│   ... (one per endpoint)
   │ api_processor│      │ api_processor│
   └──────┬───────┘      └──────┬───────┘
          │                     │
          │  Axios              │  Axios + Cheerio + AI
          ▼                     ▼
   ┌──────────────┐      ┌──────────────┐      ┌──────────────┐
   │  TMDB API    │      │ Google CSE   │      │ OpenAI-compat│
   │  (external)  │      │  (external)  │      │  AI API      │
   └──────────────┘      └──────────────┘      └──────────────┘
```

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
- `stopSearch(searchId)` — sends cooperative stop signals to all running workers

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

Returns `PaginatedResponse<ReevItem>` with `{ items, total, page, pageSize, totalPages }`.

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

6. Controller receives search:complete event (or timeout)
7. Controller queries DBService for saved results
8. Controller sends JSON response to client
9. Controller calls engine.stopSearch(searchId)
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
  dispatch ──── wait (max 15s) ──── query DB ──── res.json() ──── stopSearch()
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

### Startup (`src/index.ts`)
```
1. ConnectionManager.getInstance().init()    →  MongoDB + Redis connected
2. new DBService().init()                    →  model ready
3. new ReevEngine().init()                   →  worker pools created
4. createApp({ engine, dbService })          →  Express app configured
5. app.listen(PORT)                          →  accepting requests
```

### Shutdown (SIGINT / SIGTERM)
```
1. engine.shutdown()                         →  close all worker pools
2. connectionManager.shutdown()              →  disconnect MongoDB + Redis
3. process.exit(0)
```

---

## Schema & Data Model

All results — regardless of source — are normalised into a single `ReevItem` document:

```
reevitems collection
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
│  itemInfo: Mixed      (category-specific schema fields)  │
└──────────────────────────────────────────────────────────┘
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
