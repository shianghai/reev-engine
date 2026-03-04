# Reev Engine — Codebase Documentation (AI Reference)

> **Purpose**: This document describes the full architecture, file structure, data flow, conventions, and extension points of the `reev-engine` project so that an AI assistant can add features accurately.

---

## 1. Project Overview

**Reev Engine** is a Node.js (ES Modules) multi-threaded search aggregation engine with an HTTP API layer. It queries multiple external APIs (TMDB, Google Custom Search, etc.) in parallel using worker threads, normalises the results into a unified schema, and persists them to MongoDB. An Express-based REST API accepts search requests, dispatches them to the engine, and returns results from the database. A phrase-level cache prevents redundant API calls across runs.

### Key Characteristics

| Attribute | Detail |
|---|---|
| Runtime | Node.js (ES Modules — `"type": "module"` in package.json) |
| API Framework | `express` (v5) |
| Concurrency Model | `node:worker_threads` via a custom `WorkerPool` class |
| Database | MongoDB via `mongoose` (v7) |
| Cache | Redis via `redis` (node-redis v4) |
| HTTP Client | `axios` (v1.3) |
| Config | `dotenv` — expects a `.env` file with `MONGODB_URI` and optionally `REDIS_URL`, `PORT` |
| Entry Point | `index.js` (`npm start`) — starts the API server and engine |

### Dependencies

- `axios` ^1.3.4 — HTTP requests to external APIs
- `cheerio` ^1.2.0 — HTML parsing for page crawling
- `dotenv` ^16.0.3 — Environment variable loading
- `express` ^5.1.0 — HTTP API framework
- `mongoose` ^7.0.3 — MongoDB ODM
- `redis` ^4.6.13 — Redis client for phrase caching

---

## 2. Directory Structure & File Inventory

```
reev-engine/
├── index.js                          # Entry point — starts API server + engine
├── package.json                      # ESM project config
├── .env                              # (expected) must contain MONGODB_URI
│
├── api/                              # HTTP API layer (Express)
│   ├── server.js                     # Express app factory — createApp({ engine, dbService })
│   ├── routes/
│   │   └── search.js                 # GET /api/search route definition
│   └── controllers/
│       └── search_controller.js      # Search handler — triggers engine, waits, queries DB
│
├── engine/                           # Core search aggregation engine
│   └── reev_engine.js                # ReevEngine class — manages worker pools, dispatches searches
│
├── classes/                          # Core reusable classes
│   ├── base_api.js                   # BaseApi — axios wrapper base class for API wrappers
│   ├── db_handler.js                 # DBHandler — stub/placeholder (not fully implemented)
│   ├── end_point_handler.js          # EndPointHandler — EventEmitter that drives paginated API calls
│   ├── page_crawler.js               # PageCrawler — fetches web pages and extracts clean text for AI analysis
│   ├── phrase_cache.js               # PhraseCache — Redis-backed search phrase cache
│   └── worker_pool.js               # WorkerPool — manages a pool of worker threads
│
├── data/
│   └── api_categories.js             # APICategories — the API registry (config array)
│
├── processors/
│   └── api_processor.js              # Worker thread script — receives a task, calls API, saves results
│
├── schemas/
│   ├── category_schemas.js           # Mongoose sub-schemas: MovieSchema, GoogleSchema
│   ├── phrase_cache_schema.js        # (UNUSED) Legacy Mongoose schema for the old MongoDB phrase cache
│   └── reev_item_schema.js           # ReevItemSchema — unified item stored in `reevitems` collection
│
├── services/
│   ├── ai_service.js                 # AIService — MCP-style AI analysis of crawled page content
│   ├── db_service.js                 # DBService — queries reevitems collection for the API layer
│   └── mongo.js                      # Legacy CommonJS mongo connect/disconnect (NOT used by main flow)
│
├── utils/
│   ├── axios_utils.js                # retryWithBackoff() — exponential backoff retry helper
│   ├── mongo_utils.js                # saveResponse(), getPhraseCache(), constructId(), destructId()
│   └── schema_utils.js              # GetSchemaData() — maps API response fields via schemaMapper
│
└── wrappers/                         # API-specific wrapper modules (one folder per provider)
    ├── google/
    │   └── google.js                 # Google Custom Search wrapper (extends BaseApi) + page crawl & AI enrichment
    └── movies/
        └── tmdb/
            ├── tmdb.js               # TMDB wrapper (extends BaseApi)
            └── tmdb_schema.js        # TMDB-specific Mongoose schemas + dedicated connection
```

---

## 3. Architecture & Data Flow

### 3.1 High-Level Flow

```
HTTP Client
  │
  └── GET /api/search?q=<query>&category=...&delay=...
        │
        └── api/controllers/search_controller.js
              │
              ├── 1. Calls engine.search(query, options)
              │     │
              │     └── engine/reev_engine.js (ReevEngine)
              │           │
              │           ├── Reads APICategories (data/api_categories.js)
              │           ├── For each matching API, dispatches tasks to WorkerPool
              │           │     │
              │           │     └── WorkerPool posts the task to an available Worker thread
              │           │           │
              │           │           └── Worker runs processors/api_processor.js
              │           │                 │
              │           │                 ├── Dynamically imports the API wrapper module
              │           │                 ├── Creates PhraseCache, API instance, EndPointHandler
              │           │                 ├── Paginated request loop:
              │           │                 │     API call → parse → save to MongoDB → update cache → next page
              │           │                 └── Posts completion message to main thread
              │           │
              │           └── Returns { searchId, totalTasks } immediately (non-blocking)
              │
              ├── 2. Waits configurable delay (default 3000ms) for engine to save results
              │
              ├── 3. Calls dbService.searchItems({ searchPhrase, ... })
              │     └── Queries `reevitems` MongoDB collection with filters and pagination
              │
              └── 4. Returns JSON response with results
```

### 3.2 Concurrency Model

- **Main thread** (`index.js`): Starts Express API server + initialises `ReevEngine` with worker pools.
- **API layer** (`api/`): Express routes accept HTTP requests and coordinate engine + DB queries.
- **Engine** (`engine/reev_engine.js`): Creates `WorkerPool` instances, dispatches tasks, emits events.
- **Worker threads** (`processors/api_processor.js`): Each runs one endpoint query lifecycle (paginated).
- **WorkerPool** (`classes/worker_pool.js`): Manages a fixed-size pool. If all workers are busy, tasks queue and are dispatched when a worker frees up via `kWorkerFreedEvent`. Emits `'done'` when all tasks complete and all workers are idle.

### 3.3 Pagination Loop (inside a worker)

1. `EndPointHandler.handleRequestMethod(pageNumber, totalPages)` calls `apiInstance[endpointName](pageNumber)`.
2. On HTTP 200: emits `'data'` with `response.data`.
3. On retryable status (408, 429, 500, 502, 503): uses `retryWithBackoff()` then emits `'data'`.
4. `responseListener` receives data, calls `apiInstance[responseParserName]()`, then `saveResponse()`.
5. `saveResponse()` persists items, updates the phrase cache, returns `{current_page, total_pages}`.
6. If more pages remain, `apiInstance[nextPageGetterName]()` determines the next page → `endPointHandler.emit('saved', nextPage, totalPages)` → loops back to step 1.
7. When done or on error: emits `'done'` → worker posts message to main thread.

---

## 4. Detailed File Reference

### 4.1 `index.js` — Entry Point

- Imports `ReevEngine`, `DBService`, and `createApp`.
- Initialises the database service (`DBService.init()`).
- Initialises the engine (`ReevEngine.init()` — creates worker pools).
- Registers engine event listeners for logging.
- Creates the Express app via `createApp({ engine, dbService })`.
- Starts listening on `PORT` (default 3000).
- Handles graceful shutdown on SIGINT/SIGTERM.

### 4.1a `engine/reev_engine.js` — ReevEngine

```js
class ReevEngine extends EventEmitter {
  constructor()
  init()                           // creates worker pools for all APIs
  search(query, options)           // dispatches tasks, returns { searchId, totalTasks }
  getSearchStatus(searchId)        // returns active search info or null
  shutdown()                       // terminates all worker pools
}
```

- Extends `EventEmitter`. Emits: `search:started`, `search:result`, `search:error`, `search:complete`.
- `search()` resolves immediately after dispatching (non-blocking).
- Supports filtering by `category` and `api` name.
- Each search gets a unique `searchId` for tracking.

### 4.1b `api/server.js` — Express App Factory

```js
export default function createApp({ engine, dbService }) → express.Application
```

- Configures middleware (`express.json()`).
- Mounts routes under `/api`.
- Provides `/health` endpoint.
- Injects `engine` and `dbService` via `app.set()`.
- Includes 404 and error handlers.

### 4.1c `api/routes/search.js` — Search Route

- `GET /api/search` → `searchHandler`

### 4.1d `api/controllers/search_controller.js` — Search Controller

```js
export async function searchHandler(req, res, next)
```

**Query parameters:**

| Param | Required | Default | Description |
|---|---|---|---|
| `q` | Yes | — | Search phrase |
| `category` | No | all | Filter by category (e.g. `movies`, `Google`) |
| `source` | No | all | Filter by API source name (e.g. `Tmdb`) |
| `page` | No | 1 | Pagination page number |
| `limit` | No | 20 | Results per page (max 100) |
| `delay` | No | 3000 | Ms to wait for engine to save results before querying DB |

**Flow:** Dispatches search → waits `delay` ms → queries DB → returns results.

### 4.1e `services/db_service.js` — DBService

```js
class DBService {
  async init()                                     // ensures mongoose connection + model
  async searchItems({ searchPhrase, category, sourceName, page, limit, sortBy, sortOrder })
  async getItemById(id)
}
```

- Queries the `reevitems` collection with regex-based phrase matching.
- Supports pagination, sorting, and filtering by category/source.
- Returns `{ items, total, page, limit, totalPages }`.

### 4.2 `classes/base_api.js` — BaseApi

```js
class BaseApi {
  constructor(baseURL, headers = {})  // creates axios instance
  async makeRequest(url, method = 'GET', data = null) // generic request method
}
```

- All API wrappers extend this class.
- The `axios` instance is stored as `this.client`.

**Convention for new wrappers**: Extend `BaseApi`, call `super(baseUrl)`, use `super.makeRequest(url)` for requests.

### 4.3 `classes/worker_pool.js` — WorkerPool

```js
class WorkerPool extends EventEmitter {
  constructor(numThreads, workerFile)
  addNewWorker()
  runTask(task, callback)
  close()
}
```

- Uses `node:worker_threads` `Worker`.
- Each worker runs the file at `workerFile` (relative to this module's URL).
- Task info is tracked via `WorkerPoolTaskInfo` (extends `AsyncResource`).
- Emits `'done'` when all queued tasks complete and all workers are free.

### 4.4 `classes/end_point_handler.js` — EndPointHandler

```js
class EndPointHandler extends EventEmitter {
  constructor(apiInstance, endpointName, errorHandlerName, responseParserName, 
              totalPagesGetterName, currentPageGetterName, responseListener, doneListener)
  async handleRequestMethod(pageNumber, totalPages)
  async responseEmitter(response)
}
```

- Drives the paginated request loop for one endpoint.
- Listens on: `'data'`, `'done'`, `'saved'`.
- On retryable HTTP errors, calls `retryWithBackoff()`.
- On request/response errors, invokes the API's named error handler (if provided) and emits `'done'`.

### 4.5 `classes/phrase_cache.js` — PhraseCache

```js
class PhraseCache {
  constructor(searchPhrase, endpointName)  // creates a Redis client connection
  async ensureConnected()                  // lazily connects the Redis client
  async getCache(endPointId)               // GET phrase_cache:{endPointId}, returns object with Map
  async saveCache(cache)                   // SET phrase_cache:{endPointId}, serialises Map to JSON
  async disconnect()                       // cleanly disconnects the Redis client
}
```

- Each instance opens a **separate** Redis client connection (important: each worker thread gets its own).
- Data is stored as JSON strings in Redis under the key pattern `phrase_cache:{endPointId}`.
- `cachedPhrases` is serialised as a plain object in Redis and returned as a `Map` for backward compatibility.

### 4.6 `classes/db_handler.js` — DBHandler (Stub)

- Skeleton class with empty getter/setter. **Not wired into the main flow.** Placeholder for future use.

### 4.7 `data/api_categories.js` — API Registry

Exports `APICategories`: an array of category objects. Each category has:

```js
{
  name: String,           // e.g. 'movies', 'Google'
  apiList: [apiConfig]    // array of API configurations
}
```

Each `apiConfig`:

| Property | Type | Description |
|---|---|---|
| `name` | `string` | Display name (e.g. `'Tmdb'`, `'Google Search'`) |
| `apiKey` | `string` | API key (currently hardcoded) |
| `baseUrl` | `string` | Base URL for the API |
| `_idProps` | `string[]` | Fields used to construct the unique DB `id` |
| `modulePath` | `string` | Relative path to the wrapper module (from `processors/`) |
| `endPointNames` | `string[]` | Method names on the wrapper class to call |
| `errorHandlerName` | `string` | Method name for error handling on the wrapper |
| `responseParserName` | `string` | Method name for parsing raw response on the wrapper |
| `totalPagesGetterName` | `string` | Method name to get total pages from response |
| `currentPageGetterName` | `string` | Method name to get current page from response |
| `nextPageGetterName` | `string` | (optional) Method name to get next page start index |
| `schemaMapper` | `Object[]` | Maps unified schema field names → API response field names |

**Convention for adding a new API**:
1. Create a wrapper in `wrappers/<category>/<api_name>/<api_name>.js` extending `BaseApi`.
2. Implement endpoint methods, response parser, error handler, and pagination getters.
3. Add a `schemaMapper` that maps your API's response fields to the unified schema fields.
4. Add an entry in `api_categories.js` under the appropriate category (or create a new category).
5. Optionally add a category-specific sub-schema in `schemas/category_schemas.js`.

### 4.8 `processors/api_processor.js` — Worker Thread Script

- Runs inside worker threads (checks `!isMainThread`).
- Receives a `task` object via `parentPort.on('message')`.
- Destructures all config from the task.
- Dynamically imports the wrapper module (`await import(modulePath)`).
- Sets up `dbItemProps` (category, sourceName, sourceUrl, sourceEndpoint, searchPhrase).
- Creates `PhraseCache`, API instance, and `EndPointHandler`.
- `responseListener`: parses response, calls `saveResponse()`, determines next page.
- `doneListener`: posts completion message to main thread and closes the port.
- Fetches existing cache to determine `lastPageQueried` and resumes from there.

### 4.9 `schemas/reev_item_schema.js` — ReevItemSchema (Unified)

```js
const ReevItemSchema = new Schema({
  id:              { type: String, unique: true },  // constructed via constructId()
  category:        String,                          // e.g. 'movies', 'Google'
  sourceName:      String,                          // e.g. 'Tmdb', 'Google Search'
  sourceUrl:       String,                          // base URL of the API
  sourceEndpoint:  String,                          // endpoint method name
  searchPhrase:    String,                          // the query string
  itemInfo:        { type: Schema.Types.Mixed }     // category-specific data (from schemaMapper)
});
```

- Stored in the `reevitems` MongoDB collection.
- `itemInfo` holds the mapped fields (flexible mixed type).
- Also exports `MongooseConnection` (a `mongoose.connect()` promise).

### 4.10 `schemas/phrase_cache_schema.js` — PhraseCacheSchema (UNUSED)

> **Note**: This file is no longer used. The phrase cache has been migrated from MongoDB to Redis (see `classes/phrase_cache.js`). The file is retained for reference only.

The equivalent data structure stored in Redis is:

```js
// Redis key: phrase_cache:{endPointId}
// Redis value (JSON string):
{
  endPointId:    String,
  apiName:       String,
  cachedPhrases: {
    "<searchPhrase>": {
      lastPageQueried: Number,
      totalPages:      Number,
      lastQueryDate:   Number   // Date.now() timestamp
    }
  }
}
```

- One Redis key per endpoint. `cachedPhrases` is a plain object in Redis, converted to a `Map` when returned by `PhraseCache.getCache()`.
- Tracks the last page queried per search phrase so pagination can resume.

### 4.11 `schemas/category_schemas.js` — Category Sub-Schemas

Defines `MovieSchema` and `GoogleSchema` as Mongoose schemas. These represent the shape of `itemInfo` for their respective categories. Not enforced at DB level (since `itemInfo` is `Mixed`), but serve as documentation and can be used for validation.

`GoogleSchema` includes AI-enriched fields populated by the page crawler + AI analysis pipeline:
`ai_summary`, `ai_category`, `ai_keywords`, `ai_sentiment`, `ai_relevance_score`, `ai_content_quality`, `ai_language`, `ai_entities`, `ai_topics`.

### 4.12 `wrappers/movies/tmdb/tmdb.js` — TMDB Wrapper

```js
class Tmdb extends BaseApi {
  constructor(apiKey, baseUrl, query)
  
  // Endpoint methods (called by name from endPointNames config):
  async searchMovie(page)
  async searchTvShow(page)
  async searchPeople(page)
  async getMovieRating(movie_id)
  async getMovieGenres()
  
  // Parser (called by name from responseParserName config):
  async parseTmdbResponse(response, schemaMapper)
  
  // Error handler (called by name from errorHandlerName config):
  handleTmdbError(error)
  
  // Pagination getters (called by name from config):
  getCurrentPageNumber(response)
  getTotalPagesNumber(response)
  getNextPage(response)
}
```

**Note**: `parseTmdbResponse` is `async` and uses `GetSchemaData` plus additional logic to resolve genre IDs to names and construct full poster URLs.

### 4.13 `wrappers/google/google.js` — Google Custom Search Wrapper

```js
class Google extends BaseApi {
  constructor(apiKey, baseUrl, query)  // also creates PageCrawler and AIService instances
  
  // Endpoint methods:
  async searchGoogle(page)
  
  // Page crawling & AI enrichment:
  async crawlAndAnalysePage(searchResultItem)        // crawls a URL, analyses with AI, returns enriched item
  async parseGoogleResponseWithCrawl(response)       // parses response + crawls & AI-enriches each result
  async _batchCrawl(items, concurrency)               // concurrent crawl helper (default 5 at a time)
  
  // Original parser (non-crawled):
  parseGoogleResponse(response)
  
  // Error & pagination:
  handleGoogleError(error)
  getTotalPages(response)
  getCurrentPage(response)
  getNextPage(response)
}
```

**Page Crawl + AI Flow**: When `parseGoogleResponseWithCrawl` is used as the `responseParserName` (default config),
each Google search result URL is crawled via `PageCrawler`, the extracted text is sent to `AIService` for analysis,
and the AI-generated context (`_aiContext`) is attached to each result item. The `schemaMapper` then maps
`_aiContext.*` fields to the unified schema (ai_summary, ai_category, ai_keywords, etc.).

To use the non-crawled parser, change `responseParserName` to `'parseGoogleResponse'` in `api_categories.js`.

### 4.14 `wrappers/movies/tmdb/tmdb_schema.js` — TMDB Dedicated Schemas

- Defines `TmdbMovieSchema`, `TmdbTvShowSchema`, `TmdbPeopleSchema`.
- Creates a dedicated `mongoose.createConnection()` for TMDB models.
- **Not used by the main flow** — the main flow uses `ReevItemSchema`. This file exists for direct TMDB data operations.

### 4.15 `utils/schema_utils.js` — GetSchemaData()

```js
export function GetSchemaData(data, schemaMapper) → Object
```

- Takes a single data object and a `schemaMapper` array.
- Each mapper entry is `{ unifiedFieldName: apiFieldName }`.
- If `apiFieldName` is an array, it traverses nested properties (e.g. `['pagemap', 'cse_image', 'src']`).
- Returns a new object with unified field names and corresponding values.

### 4.16 `utils/mongo_utils.js` — Database Utilities

```js
// Save parsed API results to MongoDB
async function saveResponse(data, schema, connection, _idProps, dbItemProps, cacheInstance, schemaMapper) → { current_page, total_pages }

// Get or create phrase cache for an endpoint
export async function getPhraseCache(cacheInstance, endPointName, apiName, searchPhrase) → cache document

// Build a unique ID string from specified properties
export function constructId(data, _idProps) → JSON string

// Parse an ID back to an object
export function destructId(id) → Object
```

- `saveResponse` iterates `data.results`, creates a `reevitems` model instance per item, saves it, updates the cache. On duplicate key error (code 11000), filters out the duplicate and retries with remaining items.

### 4.17 `utils/axios_utils.js` — retryWithBackoff()

```js
function retryWithBackoff(fn, retries = 5, delay = 1000) → Promise
```

- Exponential backoff: delay doubles each retry.
- Used by `EndPointHandler` for retryable HTTP status codes.

### 4.18 `classes/page_crawler.js` — PageCrawler

```js
class PageCrawler {
  constructor(options)              // configures timeout, maxContentLength, maxTextLength
  async fetchPage(url)              // GET request, returns raw HTML or null
  extractContent(html)              // cheerio-based extraction → { text, meta }
  async crawl(url)                  // fetchPage + extractContent combined
}
```

- Uses `axios` to fetch page HTML and `cheerio` to parse it.
- Strips non-content elements (scripts, styles, nav, footer, ads) and extracts the main article/body text.
- Extracts metadata: `<title>`, meta description, keywords, Open Graph tags, canonical URL.
- Truncates text to `maxTextLength` (default 8000 chars) to fit AI model context windows.

### 4.19 `services/ai_service.js` — AIService

```js
class AIService {
  constructor(options)                                      // configures API key, base URL, model
  get isConfigured()                                        // true if AI_API_KEY is set
  async analysePageContent({ searchPhrase, pageText, pageMeta, searchResult })  // → structured analysis object
  _validateAndNormalize(data)                               // ensures correct types and enum values
}
```

- MCP-style AI service using an OpenAI-compatible chat completions API.
- Works with OpenAI, Azure OpenAI, Anthropic (via compatible proxy), Ollama, LM Studio, or any compatible endpoint.
- Sends a system prompt defining the expected JSON schema + the crawled page content.
- Returns structured analysis: `ai_summary`, `ai_category`, `ai_keywords`, `ai_sentiment`, `ai_relevance_score`, `ai_content_quality`, `ai_language`, `ai_entities`, `ai_topics`.
- Validates and normalises the AI response to ensure correct types and enum values.
- Gracefully returns `null` if not configured (no `AI_API_KEY`) or if content is too short.

### 4.20 `services/mongo.js` — Legacy Mongo Service

- **CommonJS module** (`require`/`module.exports`) — incompatible with the rest of the ESM codebase.
- Provides `connectToMongo()` and `disconnectFromMongo()`.
- **Not imported anywhere in the main flow.** Likely legacy code.

---

## 5. Data Models (MongoDB)

### Collection: `reevitems`

| Field | Type | Description |
|---|---|---|
| `id` | String (unique) | JSON-stringified composite key from `_idProps` |
| `category` | String | Category name (e.g. `'movies'`, `'Google'`) |
| `sourceName` | String | API name (e.g. `'Tmdb'`, `'Google Search'`) |
| `sourceUrl` | String | API base URL |
| `sourceEndpoint` | String | Endpoint method name |
| `searchPhrase` | String | The search query |
| `itemInfo` | Mixed | Mapped data from the API response |

### Redis Cache: Phrase Cache

Phrase cache data is now stored in Redis instead of MongoDB.

| Redis Key Pattern | Value Type | Description |
|---|---|---|
| `phrase_cache:{endPointId}` | JSON String | Contains `endPointId`, `apiName`, and `cachedPhrases` object |

Each `cachedPhrases` entry (keyed by search phrase) contains:

| Field | Type | Description |
|---|---|---|
| `lastPageQueried` | Number | Last page number that was processed |
| `totalPages` | Number | Total pages available from the API |
| `lastQueryDate` | Number | Timestamp (ms) of the last query |

---

## 6. Schema Mapper Convention

The `schemaMapper` is an array of single-key objects that map **unified field names** (used in `itemInfo`) to **API response field names**.

### Simple mapping:
```js
{ title: 'title' }          // itemInfo.title = apiResponse.title
{ is_adult: 'adult' }       // itemInfo.is_adult = apiResponse.adult
```

### Nested mapping (array path):
```js
{ image_url: ['pagemap', 'cse_image', 'src'] }
// itemInfo.image_url = apiResponse.pagemap.cse_image[0].src
```

The `GetSchemaData()` function in `utils/schema_utils.js` resolves these mappings. When the path is an array, it traverses into nested objects; if any segment is an array, it takes `[0]`.

---

## 7. How to Add a New API Integration

### Step-by-step:

1. **Create the wrapper module**: `wrappers/<category>/<api_name>/<api_name>.js`
   - Extend `BaseApi` from `classes/base_api.js`.
   - Constructor: `constructor(apiKey, baseUrl, query)` → call `super(baseUrl)`.
   - Implement endpoint methods: `async <endpointName>(page) → response`.
   - Implement response parser: `<responseParserName>(response) → { results: Array, currentPage: Number, totalPages: Number }`.
   - Implement error handler: `<errorHandlerName>(error)`.
   - Implement pagination getters: `<totalPagesGetterName>(response)`, `<currentPageGetterName>(response)`, `<nextPageGetterName>(response)`.

2. **Define the schema mapper**: An array of `{ unifiedField: 'apiField' }` or `{ unifiedField: ['nested', 'path'] }` objects.

3. **Register in `data/api_categories.js`**:
   ```js
   {
     name: '<CategoryName>',
     apiList: [{
       name: '<ApiDisplayName>',
       apiKey: '<key>',
       baseUrl: '<url>',
       _idProps: ['field1', 'field2'],
       modulePath: '../wrappers/<category>/<api_name>/<api_name>.js',
       endPointNames: ['endpointMethod1', 'endpointMethod2'],
       errorHandlerName: '<errorHandlerMethodName>',
       responseParserName: '<parserMethodName>',
       totalPagesGetterName: '<totalPagesMethodName>',
       currentPageGetterName: '<currentPageMethodName>',
       nextPageGetterName: '<nextPageMethodName>',
       schemaMapper: [{ unifiedField: 'apiField' }, ...]
     }]
   }
   ```

4. **(Optional)** Add a sub-schema in `schemas/category_schemas.js` to document the `itemInfo` shape.

### Response parser contract:
The response parser method MUST return:
```js
{
  results: Array,       // array of result objects
  currentPage: Number,  // current page number
  totalPages: Number    // total number of pages
}
```

### Endpoint method contract:
Each endpoint method receives a `page` parameter (Number) and must return the raw axios response.

---

## 8. Key Patterns & Conventions

### 8.1 Naming Conventions
- **Wrapper classes**: PascalCase, matching the API name (e.g. `Tmdb`, `Google`).
- **Wrapper methods called by name**: The method names in the wrapper must exactly match the strings in `apiConfig` (`endPointNames`, `errorHandlerName`, `responseParserName`, pagination getter names).
- **Files**: snake_case (e.g. `base_api.js`, `worker_pool.js`).
- **Schemas**: PascalCase with `Schema` suffix (e.g. `ReevItemSchema`, `MovieSchema`).

### 8.2 Module System
- **All source files use ES Modules** (`import`/`export`).
- Exception: `services/mongo.js` uses CommonJS (legacy, unused).

### 8.3 Dynamic Method Dispatch
The system uses string-based dynamic dispatch extensively:
```js
apiInstance[endpointName](page)          // call endpoint by name
apiInstance[responseParserName](response) // call parser by name  
apiInstance[errorHandlerName](error)      // call error handler by name
apiInstance[nextPageGetterName](response) // get next page
```
This means method names in wrapper classes **must exactly match** the strings defined in `api_categories.js`.

### 8.4 Worker Communication
- Main → Worker: `worker.postMessage(task)` with a plain object (no functions, no class instances).
- Worker → Main: `parentPort.postMessage(result)` with a string or plain object.
- The `task` object is fully serializable (strings, arrays of strings, arrays of plain objects).

### 8.5 Database & Cache Connection Strategy
- `ReevItemSchema` uses the default `mongoose.connect()` (shared across all models in the same thread).
- `PhraseCache` creates its own `redis` client per instance, lazily connected on first use.
- Each worker thread establishes its own MongoDB and Redis connections (no connection sharing across threads).

### 8.6 Error Handling
- HTTP errors: `EndPointHandler` retries on 408/429/500/502/503 via `retryWithBackoff()`.
- Duplicate DB entries: caught by `saveResponse()` (error code 11000), filtered out and retried.
- Uncaught exceptions in workers: caught by `process.on('uncaughtException')`, posted to main thread.

---

## 9. Known Issues & Incomplete Features

| Issue | Location | Description |
|---|---|---|
| Hardcoded API keys | `data/api_categories.js` | Keys should be in `.env` |
| `DBHandler` stub | `classes/db_handler.js` | Empty class, not integrated |
| `services/mongo.js` CommonJS | `services/mongo.js` | Uses `require()`; not compatible with ESM codebase |
| `phrase_cache_schema.js` unused | `schemas/phrase_cache_schema.js` | Legacy MongoDB schema; cache now uses Redis |
| `tmdb_schema.js` unused | `wrappers/movies/tmdb/tmdb_schema.js` | Creates dedicated connection/models but not used by main flow |
| `parseTmdbResponse` async issue | `wrappers/movies/tmdb/tmdb.js` | Uses `.map()` with async callbacks but doesn't `await` — genre resolution may not complete |
| `schemaMapper` not passed to parser | `processors/api_processor.js` | `responseParserName` is called without passing `schemaMapper`; TMDB parser expects it |
| Typo in `responseEmitter` | `classes/end_point_handler.js` | `catch(error)` logs `err` (undefined variable) |
| No test suite | project root | No tests exist |

---

## 10. Environment Variables

| Variable | Required | Description |
|---|---|---|
| `MONGODB_URI` | Yes | MongoDB connection string |
| `PORT` | No | API server port (defaults to `3000`) |
| `REDIS_URL` | No | Redis connection URL (defaults to `redis://localhost:6379`) |
| `AI_API_KEY` | No | API key for the AI provider (OpenAI, etc.). If not set, AI analysis is skipped |
| `AI_BASE_URL` | No | Base URL for the AI API (defaults to `https://api.openai.com/v1`) |
| `AI_MODEL` | No | AI model name (defaults to `gpt-4o-mini`) |

---

## 11. Glossary

| Term | Meaning |
|---|---|
| **Category** | A grouping of related APIs (e.g. `movies`, `Google`) |
| **API Config** | A configuration object in `api_categories.js` that describes how to interact with one API |
| **Wrapper** | A class extending `BaseApi` that encapsulates all interactions with a specific external API |
| **Endpoint** | A specific search method on a wrapper (e.g. `searchMovie`, `searchTvShow`) |
| **Schema Mapper** | An array of field mappings that translates API-specific field names to unified field names |
| **Page Crawler** | Fetches web pages and extracts clean text + metadata for AI analysis |
| **AI Service** | MCP-style AI analysis service that generates structured context from crawled page content |
| **Phrase Cache** | Redis-backed cache tracking which pages have been queried per search phrase per endpoint |
| **Reev Item** | A unified database record in the `reevitems` collection |
| **Worker Pool** | A pool of `node:worker_threads` Workers that execute API processing tasks in parallel |
| **Task** | A serializable plain object sent from main thread to a worker containing all config for one endpoint query |
| **API Layer** | Express-based HTTP server that accepts search requests and returns results from the database |
| **DB Service** | Service class that queries the `reevitems` MongoDB collection for the API layer |
| **Search ID** | Unique identifier assigned to each search request for tracking |

---

## 12. Quick Reference: Adding Features

### Add a new API wrapper
→ See [Section 7](#7-how-to-add-a-new-api-integration)

### Add a new endpoint to an existing API
1. Add the method to the wrapper class.
2. Add the method name to `endPointNames` in `api_categories.js`.

### Search via the API
Send a GET request to `/api/search?q=<query>`. Optional parameters: `category`, `source`, `page`, `limit`, `delay`.

Example: `GET http://localhost:3000/api/search?q=milk&category=movies&limit=10`

### Add a new field to unified items
1. Add the field to `ReevItemSchema` in `schemas/reev_item_schema.js`.
2. Add the mapping in `schemaMapper` for each API that provides this field.
3. Update the relevant category schema in `schemas/category_schemas.js`.

### Add a new API endpoint
1. Create a new route file in `api/routes/`.
2. Create a controller in `api/controllers/`.
3. Mount the route in `api/server.js` under `/api`.

### Move API keys to environment variables
Replace hardcoded keys in `data/api_categories.js` with `process.env.TMDB_API_KEY`, `process.env.GOOGLE_API_KEY`, etc. Add them to `.env`.
