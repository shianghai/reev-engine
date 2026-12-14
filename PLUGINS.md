# Plugin System Usage Guide

> Add new API integrations to Reev Engine with zero code — everything is declared in a single YAML manifest.

---

## Table of Contents

1. [Quick Start](#1-quick-start)
2. [Plugin Directory Structure](#2-plugin-directory-structure)
3. [Manifest Reference](#3-manifest-reference)
    - [Environment Variable Placeholders](#environment-variable-placeholders)
4. [Authentication](#4-authentication)
5. [Endpoints & Pagination](#5-endpoints--pagination)
6. [Field Transforms & Lookups](#6-field-transforms--lookups)
7. [Schemas](#7-schemas)
8. [Behavior Modes](#8-behavior-modes)
9. [Persistence Configuration](#9-persistence-configuration)
10. [Hot Reload](#10-hot-reload)
11. [Environment Variables](#11-environment-variables)
12. [Troubleshooting](#12-troubleshooting)
13. [Full Example: Adding a New API](#13-full-example-adding-a-new-api)

---

## 1. Quick Start

Create a folder under `plugins/`, drop a `plugin.yaml` inside, set the required env var, and start the engine. The plugin is automatically discovered, validated, and included in every search.

```
plugins/
  myapi/
    plugin.yaml    ← your manifest
```

Minimal manifest:

```yaml
name: myapi
displayName: My API
version: 1.0.0
enabled: true

auth:
  type: query_param
  paramName: apikey
  envVar: MYAPI_KEY

baseUrl: https://api.example.com

trustScore:
  source: 7.0
  tier: free_structured

idProps: [title, id, category]

endpoints:
  - name: search
    path: /search
    method: GET
    searchParam: q
    pagination:
      type: page
      param: page
      responsePaths:
        results: results
        totalPages: total_pages

schemas: []
```

Set the env var and start:

```bash
export MYAPI_KEY=your-key-here
npm run dev
```

On startup you'll see:

```
Plugin loaded  { plugin: "myapi", version: "1.0.0" }
Plugin registry loaded 1 plugin(s)
```

---

## 2. Plugin Directory Structure

```
plugins/                       ← PLUGINS_DIR (default: ./plugins)
  tmdb/
    plugin.yaml                ← manifest
  google/
    plugin.yaml
  spotify/
    plugin.yaml
    .credentials               ← OAuth2 refresh token (auto-generated, git-ignored)
```

Rules:

- Each plugin lives in its own subdirectory of `plugins/`.
- The directory name is arbitrary — the `name` field in the manifest is what matters.
- Only subdirectories containing a `plugin.yaml` file are scanned.
- `.credentials` files are created automatically for OAuth2 `authorization_code` plugins and are excluded from git via `.gitignore`.

---

## 3. Manifest Reference

Every `plugin.yaml` must contain these top-level fields:

| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `name` | string | **yes** | — | Internal identifier. Used as category key and pool name. |
| `displayName` | string | **yes** | — | Human-readable name for logs and UI. |
| `version` | string | **yes** | — | Semantic version (e.g., `1.0.0`). |
| `enabled` | boolean | no | `true` | Whether this plugin is active. Set to `false` to disable without removing. |
| `baseUrl` | string | **yes** | — | Base URL for all endpoint paths. Must be a valid URL. |
| `auth` | object | **yes** | — | Authentication config. See [Authentication](#4-authentication). |
| `trustScore` | object | **yes** | — | Scoring config. See [Trust Score](#trust-score). |
| `idProps` | string[] | **yes** | — | Fields that uniquely identify a result item. |
| `endpoints` | array | **yes** | — | At least one search endpoint. See [Endpoints](#5-endpoints--pagination). |
| `schemas` | array | **yes** | `[]` | Category schemas for Mongoose. See [Schemas](#7-schemas). |
| `persist` | boolean | no | `true` | Save results to MongoDB. See [Persistence](#9-persistence-configuration). |
| `lookups` | object | no | — | Reference data fetches. See [Lookups](#lookups). |
| `behavior` | object | no | `{ type: "standard" }` | Standard or AI-enriched mode. See [Behavior Modes](#8-behavior-modes). |

### Trust Score / source profile

```yaml
trustScore:
  source: 9.0              # 0–10 scale, trust in raw API data      (required)
  tier: paid_community     # provenance tier                        (required)
  aiEnriched: 8.0          # 0–10, used when behavior is ai_enriched

  # ── Optional quality-model fields. Every one of these defaults from
  #    `tier`, so an existing manifest needs no changes. ──
  reliability: 90          # 0–100 historical correctness / uptime of the source
  authority: 75            # 0–100 weight of this source's vote when sources disagree
  independent: true        # is this an independent organisation? (see below)
  refreshIntervalHours: 48 # how fast this source's data goes stale
```

These feed the six-attribute quality model (see ARCHITECTURE.md). `tier` must be
one of: `paid_official`, `paid_structured`, `paid_community`, `free_structured`,
`ai_enriched`, `free_unverified`, `scraped`, `unverified`, `unknown` — an
unrecognised tier is now a **validation error** rather than a silent downgrade
to the lowest profile.

Two fields deserve thought rather than a copied default:

- **`authority`** decides who wins when sources disagree. A first-party API that
  owns the data should outrank an aggregator reporting on it.
- **`independent`** should be `false` for anything that republishes other
  people's data (search indexes, scrapers, mirrors). Two non-independent sources
  agreeing may be one upstream error repeated, so their corroboration is
  weighted down.

Tier defaults (`src/commons/quality/tier_defaults.ts`):

| tier | sourceTrust | reliability | authority | independent | refreshHrs |
|---|---|---|---|---|---|
| `paid_official` | 95 | 97 | 100 | yes | 24 |
| `paid_structured` | 88 | 93 | 85 | yes | 24 |
| `paid_community` | 85 | 90 | 75 | yes | 48 |
| `free_structured` | 70 | 82 | 55 | yes | 24 |
| `ai_enriched` | 72 | 80 | 50 | no | 12 |
| `free_unverified` | 55 | 65 | 35 | yes | 24 |
| `scraped` | 50 | 60 | 30 | no | 12 |
| `unverified` / `unknown` | 40 | 50 | 20 | no | 24 |

### Environment Variable Placeholders

Anywhere in the manifest you can reference an environment variable using the
`${{env.VAR_NAME}}` syntax. The placeholder is substituted at plugin-load time
with `process.env.VAR_NAME`. This works in any string field — endpoint `params`,
`path`, header values, `lookups`, etc.

```yaml
endpoints:
  - name: searchGoogle
    path: /customsearch/v1
    params:
      cx: ${{env.GOOGLE_CUSTOM_SEARCH_ENGINE_ID}}   # resolved from process.env
      c2coff: "1"
```

Rules:

- Placeholder grammar: `${{env.NAME}}` (case-insensitive `env`, whitespace
  inside the braces is allowed).
- Names must match `[A-Z0-9_]+`.
- If a referenced env var is missing, the plugin is **disabled at load time**
  with reason `Missing env vars: …`, just like a missing `auth.envVar`.
- Other placeholder namespaces (e.g. `${{auth}}`) are **not** touched by this
  pass — they are reserved for runtime substitution by the request builder
  (auth params are merged into every request automatically; you do not need
  to repeat them in `params`).
- Resolution is recursive: arrays and nested objects are walked.
- Resolution happens **once at load time**, not per request, so there is no
  runtime cost.

---

## 4. Authentication

Set `auth.type` to one of the six supported types. The engine resolves credentials at request time — you never embed secrets in YAML.

### `query_param`

Appends an API key as a URL query parameter.

```yaml
auth:
  type: query_param
  paramName: api_key          # query param name
  envVar: TMDB_API_KEY        # env var holding the key
```

Request: `GET /search/movie?query=dune&api_key=<TMDB_API_KEY>`

### `bearer`

Sends a `Bearer` token in the `Authorization` header.

```yaml
auth:
  type: bearer
  envVar: SOME_API_TOKEN
```

Header: `Authorization: Bearer <SOME_API_TOKEN>`

### `header`

Sends a token in a custom header.

```yaml
auth:
  type: header
  paramName: X-API-Key          # header name
  envVar: CUSTOM_API_KEY
```

Header: `X-API-Key: <CUSTOM_API_KEY>`

### `basic`

HTTP Basic Auth — username and password from env vars, Base64-encoded.

```yaml
auth:
  type: basic
  basic:
    usernameEnvVar: API_USER
    passwordEnvVar: API_PASS
```

Header: `Authorization: Basic <base64(user:pass)>`

### `oauth2` — Client Credentials

For machine-to-machine APIs. Tokens are fetched automatically and cached with a 60-second safety buffer before expiry.

```yaml
auth:
  type: oauth2
  oauth2:
    grantType: client_credentials
    tokenUrl: https://accounts.spotify.com/api/token
    clientIdEnvVar: SPOTIFY_CLIENT_ID
    clientSecretEnvVar: SPOTIFY_CLIENT_SECRET
    scopes:                          # optional
      - user-read-email
```

Flow:
1. Engine sends `POST tokenUrl` with `grant_type=client_credentials` and Basic auth.
2. Receives `access_token` + `expires_in`.
3. Token cached in memory. Refreshed 60 seconds before expiry.
4. On 401 response: token is invalidated, refreshed, and the request retried once.

### `oauth2` — Authorization Code

For user-delegated access. Requires a persisted refresh token.

```yaml
auth:
  type: oauth2
  oauth2:
    grantType: authorization_code
    tokenUrl: https://oauth.example.com/token
    authorizationUrl: https://oauth.example.com/authorize
    redirectUri: https://myapp.com/callback
    clientIdEnvVar: OAUTH_CLIENT_ID
    clientSecretEnvVar: OAUTH_CLIENT_SECRET
    refreshTokenEnvVar: OAUTH_REFRESH_TOKEN
```

Flow:
1. On startup, the refresh token is loaded from `refreshTokenEnvVar` or `plugins/<name>/.credentials`.
2. The engine exchanges it for an access token via `POST tokenUrl`.
3. If the provider returns a rotated refresh token, it's persisted to `.credentials` automatically.
4. `.credentials` is git-ignored.

### `none`

For public APIs with no authentication.

```yaml
auth:
  type: none
```

### 401 Retry Behavior

For OAuth2 auth types, when a request returns HTTP 401:

1. The cached token is invalidated.
2. A new token is fetched (respecting a concurrent-refresh lock so only one refresh is in-flight).
3. The original request is retried once with the new token.
4. If the retry also fails, the error propagates.

---

## 5. Endpoints & Pagination

Each plugin declares one or more search endpoints. Each endpoint maps to a worker thread in the engine's pool.

### Endpoint Fields

```yaml
endpoints:
  - name: searchMovie              # endpoint identifier
    path: /search/movie            # appended to baseUrl
    method: GET                    # GET or POST
    category: movie                # schema registry key, or "inferenced" (AI picks)
    subcategory: Feature Film      # optional finer classification for these items
    params:                        # static query params (optional)
      language: en-US
      include_adult: "false"
    searchParam: query             # the param name for the search term
    pagination: ...                # see below
    fieldTransforms: ...           # optional, see §6
    schemaMapper: ...              # optional, maps internal → API field names
```

The full request URL is built as:
```
<baseUrl><path>?<searchParam>=<query>&<pagination.param>=<page>&<...params>&<auth params>
```

### Detail endpoint (entity refresh)

An optional `detail` block tells the entity refresher how to re-fetch ONE stored record without re-running a search
(see [design 0005](docs/design/0005-entity-refresher.md)). It reuses the plugin's auth, lookups, `fieldTransforms`
and `transformer`, so the response comes back in the same shape as a search hit.

```yaml
endpoints:
  - name: searchMovie
    path: /search/movie
    detail:
      path: /movie/{id}            # required; "{id}" is replaced with the resolved id
      idFrom: url                  # required; dot path on the stored entity (e.g. itemInfo.id)
      idPattern: '(\d+)$'          # optional; regex, capture group 1 is the id
      params: { language: en-US }  # optional extra query params
      responsePath: data           # optional; where the record sits in the body (default: whole body)
```

A `404`/`410` marks the entity `status: unknown`; other failures back off exponentially (5 min doubling, capped at 7 days).
Without a `detail` block, `ai_enriched` sources are recrawled and everything else falls back to re-running the entity's
search phrase. `itemInfo` is merged key by key on refresh, so a sparser detail response never blanks stored fields.

### Categories & Subcategories

`category` must be a schema registry key (§7) or `inferenced`, which defers
classification to the AI at runtime. `subcategory` is a finer label written onto
every persisted item from the endpoint; for `ai_enriched` sources it is derived
per item instead of taken from the manifest.

**`inferenced` never reaches the database.** It is a manifest-level instruction,
not a category: it backs no schema, so a record stored under it could be neither
validated nor scored against one. When runtime classification produces nothing —
AI disabled, crawl failed, provider error — the record is stored under `google`,
the registry's generic web-page category, and its `itemInfo` is built from the
endpoint's `schemaMapper` and validated against that schema. An unclassified
result is therefore shaped exactly like a classified one; only `enriched: false`
and `status: "unknown"` distinguish it. Deterministic sources are unaffected —
their mapper output is stored verbatim under their declared category.

To discover what the service covers — every category, the domain it groups
under, its description and the subcategories recognised beneath it:

```
GET /api/categories                      # real categories only
GET /api/categories?inferenced=true      # plus the `inferenced` pseudo-category
```

```json
{
  "count": 43,
  "domains": [{ "key": "entertainment", "label": "Entertainment" }, ...],
  "categories": [
    {
      "key": "movie",
      "label": "Movie",
      "domain": "entertainment",
      "domainLabel": "Entertainment",
      "description": "Films, movies, cinema",
      "dynamic": false,
      "subcategories": ["Feature Film", "Documentary", "Short Film", ...]
    }
  ],
  "subcategories": ["Actor", "Aircraft", "Album", ...]
}
```

Everything in this payload is read off the schema registry
(`src/commons/schemas/schema_registry.ts`), where each entry carries its
`label`, `domain` and `subcategories` next to the Mongoose schema. A category
exists because a schema is registered for it, so categories a plugin registers
at runtime appear alongside the built-ins (flagged `dynamic: true`) and adding
a built-in schema needs no separate bookkeeping.

Categories and subcategories are **independent vocabularies**. Each category
carries the subcategories most often seen under it, but the top-level
`subcategories` array is the flat union of them all, and any category may be
paired with any subcategory. Neither list is closed — any non-empty string
validates.

The same payload is served at `GET /api/admin/categories` for the portal, whose
endpoint editor uses the two flat lists to populate its category and
subcategory pickers.

### Schema Mapper

Maps internal field names (left) to API response field paths (right):

```yaml
    schemaMapper:
      - title: title
      - image_url: poster_path
      - description: overview
      - vote_average: vote_average
```

Array paths are supported for nested values:

```yaml
      - image_url: [pagemap, cse_image, src]
```

### Pagination Types

#### `page` — Page Number

```yaml
    pagination:
      type: page
      param: page                            # query param name
      responsePaths:
        results: results                     # path to result array
        totalPages: total_pages              # path to total page count
        currentPage: page                    # optional
```

Sends: `?page=1`, `?page=2`, ...

#### `offset` — Offset / Start Index

```yaml
    pagination:
      type: offset
      param: start                           # query param for the offset value
      responsePaths:
        results: items
        totalResults: [queries, request, "0", totalResults]
        nextPage: [queries, nextPage, "0", startIndex]
      itemsPerPage: 10                       # required — items per page
      maxPages: 10                           # optional — cap max pages
      totalResultsType: string               # "string" if totalResults is a stringified number
```

Total pages are calculated as `ceil(totalResults / itemsPerPage)`, capped at `maxPages`.

#### `cursor` — Cursor-Based

```yaml
    pagination:
      type: cursor
      param: cursor
      responsePaths:
        results: data
        cursor: next_cursor                  # path to the next cursor value
```

### Response Path Format

Response paths can be either:

- **String**: dot-notation — `"results"`, `"data.items"`
- **Array**: explicit path segments — `["queries", "request", "0", "totalResults"]`

Array format supports numeric indices for accessing array elements (e.g., `"0"` for the first element).

---

## 6. Field Transforms & Lookups

### Field Transforms

Applied to each result item after extraction. Declared per-endpoint.

#### `prefix` — Prepend a Value

Useful for building full URLs from partial paths (e.g., image CDN prefixes):

```yaml
    fieldTransforms:
      poster_path:
        type: prefix
        value: "https://image.tmdb.org/t/p/original"
```

Effect: `"/abc123.jpg"` → `"https://image.tmdb.org/t/p/original/abc123.jpg"`

#### `lookup_map` — Map IDs to Names

Replaces ID values with human-readable names using a lookup table:

```yaml
    fieldTransforms:
      genre_ids:
        type: lookup_map
        lookup: genres                 # references a top-level lookup
```

Effect: `[28, 35]` → `["Action", "Comedy"]`

### Lookups

Lookups are reference data fetched once per search before any endpoint calls. Declare them at the top level:

```yaml
lookups:
  genres:
    path: /genre/movie/list           # endpoint path (appended to baseUrl)
    params:                            # optional query params
      language: en-US
    responsePath: genres               # path to the array in the response
    keyField: id                       # field used as lookup key
    valueField: name                   # field used as display value
```

Given this API response:

```json
{
  "genres": [
    { "id": 28, "name": "Action" },
    { "id": 35, "name": "Comedy" }
  ]
}
```

The engine builds an in-memory map: `{ 28: "Action", 35: "Comedy" }`, used by `lookup_map` transforms.

Lookups are cached for the lifetime of the wrapper instance (one search invocation).

---

## 7. Schemas

Plugins can declare new Mongoose schemas for their result categories. These are registered dynamically in the global schema registry at plugin load time.

```yaml
schemas:
  - key: movie                                    # category key
    description: "Films, movies, cinema"          # used by AI classification
    fields:
      title: String
      image_url: String
      description: String
      release_date: String
      vote_average: Number
      vote_count: Number
      genre_ids: "[String]"

  - key: person
    description: "Actors, directors, crew members"
    fields:
      name: String
      profile_path: String
      known_for_department: String
      popularity: Number
```

### Supported Field Types

| YAML Value | Mongoose Type |
|---|---|
| `String` | String |
| `Number` | Number |
| `Boolean` | Boolean |
| `Date` | Date |
| `[String]` | [String] |
| `[Number]` | [Number] |

Schemas are created with `{ _id: false, strict: false }` — extra fields from the API won't be rejected.

### Lifecycle

- **Load**: Schemas are registered when the plugin loads.
- **Hot reload**: On modification, old schemas are unregistered and new ones re-registered.
- **Removal**: Schemas are unregistered when the plugin is removed.
- **Protection**: Built-in schemas cannot be overwritten by plugins.

---

## 8. Behavior Modes

### Standard (default)

Results are parsed directly from the API response using `schemaMapper` and `fieldTransforms`. No crawling or AI processing.

```yaml
behavior:
  type: standard
```

Or simply omit the `behavior` field entirely.

### AI-Enriched

Results are treated as links to crawl. Each URL is fetched with `PageCrawler`, then classified and enriched via `AIService` (Anthropic Claude).

```yaml
behavior:
  type: ai_enriched
  crawl:
    enabled: true
    concurrency: 5                  # parallel crawl batch size
  imageUrlFallback:
    sourcePath: [pagemap, cse_image, "0", src]    # primary image location
    fallbackFromMeta: ogImage                      # fallback from OG metadata
```

Flow:
1. API returns a list of links (e.g., Google search results).
2. Links are crawled in batches of `concurrency`.
3. For each crawled page:
   - `PageCrawler` extracts text and OpenGraph metadata via Cheerio.
   - `AIService.classifyAndExtract()` makes two LLM calls:
     - **Classify**: determines the category (e.g., `movie`, `restaurant`).
     - **Extract**: pulls structured fields based on the category schema.
4. Enriched results are tagged with `_classifiedCategory`, `_extractedData`, and `_aiContext`.
5. Image fallback is applied if the primary image is missing.

> AI-enriched mode requires the `AI_API_KEY` env var to be set.

---

## 9. Persistence Configuration

By default, all search results are saved to MongoDB through the standard pipeline (deduplication, trust scoring, phrase caching in Redis).

### Disabling Persistence

Set `persist: false` to skip database writes entirely. Results are streamed back as "live results" instead.

```yaml
persist: false
```

When persistence is off:

- No MongoDB connection is opened for this plugin.
- No Redis PhraseCache is used.
- Results are posted back to the main thread via `parentPort.postMessage()`.
- Retrieve them with `engine.getLiveResults(searchId)`.

Use cases: preview/debug mode, ephemeral searches, APIs where you don't want to store results.

---

## 10. Hot Reload

When `PLUGINS_HOT_RELOAD=true` (the default), the engine watches the plugins directory for changes using chokidar.

### What's Watched

- Pattern: `**/plugin.yaml` in the `PLUGINS_DIR`
- Depth: 2 levels
- Events: file added, changed, or removed

### Behavior

1. You edit and save a `plugin.yaml`.
2. The watcher detects the change and debounces for 300ms (prevents double-reloads from editor auto-saves).
3. `engine.reloadPlugins()` is called.
4. The plugin registry re-scans the directory and computes a diff:
   - **Added**: new plugin registered, schemas created, worker pool started.
   - **Modified**: old plugin unregistered (schemas removed, credentials invalidated, pool drained), then re-registered with the new config.
   - **Removed**: plugin unregistered and pool closed.
5. The next search uses the new configuration.

No server restart required.

### Disabling Hot Reload

```bash
PLUGINS_HOT_RELOAD=false
```

Plugins are only loaded once at startup.

---

## 11. Environment Variables

### Plugin System

| Variable | Default | Description |
|---|---|---|
| `PLUGINS_DIR` | `./plugins` | Directory containing plugin subdirectories. |
| `PLUGINS_HOT_RELOAD` | `true` | Enable file watching for automatic reload. |

### Per-Plugin Auth

Each plugin's `auth` config references env vars for credentials. These are checked at plugin load time — a plugin with missing env vars is disabled with a warning.

Examples from the bundled plugins:

| Variable | Used By | Auth Type |
|---|---|---|
| `TMDB_API_KEY` | tmdb | query_param |
| `GOOGLE_CUSTOM_SEARCH_API_KEY` | google | query_param |

For OAuth2 plugins, you'll also need:

| Variable | Purpose |
|---|---|
| `<CLIENT_ID_ENV_VAR>` | OAuth2 client ID |
| `<CLIENT_SECRET_ENV_VAR>` | OAuth2 client secret |
| `<REFRESH_TOKEN_ENV_VAR>` | Initial refresh token (authorization_code only) |

### AI Enrichment

Required when using `behavior.type: ai_enriched`:

| Variable | Default | Description |
|---|---|---|
| `AI_API_KEY` | — | Anthropic API key for Claude. |
| `AI_MODEL` | `claude-sonnet-4-20250514` | Model to use. |
| `AI_MAX_TOKENS` | `4096` | Max response tokens per LLM call. |

---

## 12. Troubleshooting

### Plugin not loading

**Symptom**: Plugin doesn't appear in search results or logs show "Plugin disabled".

**Check logs** for one of these messages:

| Log Message | Cause | Fix |
|---|---|---|
| `No plugin.yaml found, skipping` | Missing or misnamed manifest file. | Ensure the file is named exactly `plugin.yaml`. |
| `Invalid plugin manifest, skipping` | YAML validation failed. | Check the logged `errors` array for specifics. |
| `Failed to parse plugin.yaml` | Malformed YAML syntax. | Validate YAML syntax (check for tab characters, unclosed quotes). |
| `Missing env vars: X, Y` | Required auth env vars not set. | Set the listed environment variables. |

### Authentication failures

**Symptom**: 401 errors in logs.

- **Static keys** (`query_param`, `bearer`, `header`): Verify the env var value is correct and active.
- **OAuth2**: Check that `tokenUrl`, `clientIdEnvVar`, and `clientSecretEnvVar` are all correct. Look for `Failed to obtain OAuth2 token` in logs. For `authorization_code`, ensure the refresh token hasn't been revoked.

### Schema conflicts

**Symptom**: `Schema key already registered as built-in` warning.

Plugin schemas cannot overwrite built-in schemas. Choose a different `key` for your schema, or remove the conflicting schema from your manifest.

### Hot reload not triggering

- Confirm `PLUGINS_HOT_RELOAD` is `true` (or unset — it defaults to `true`).
- Ensure you're editing a file named exactly `plugin.yaml` within the correct directory.
- Check logs for `Plugin watcher started` at startup.
- The watcher scans up to 2 levels deep — deeply nested manifests won't be found.

### Empty or missing results

- Verify the `responsePaths.results` path matches the actual API response structure.
- For `offset` pagination, confirm `itemsPerPage` matches the API's actual page size.
- For `ai_enriched` behavior, ensure `AI_API_KEY` is set and the target pages are crawlable.

---

## 13. Full Example: Adding a New API

This walkthrough adds integration for a fictional recipe API.

### Step 1 — Create the plugin directory

```bash
mkdir plugins/recipes
```

### Step 2 — Write the manifest

Create `plugins/recipes/plugin.yaml`:

```yaml
name: recipes
displayName: Recipe Search API
version: 1.0.0

auth:
  type: header
  paramName: X-RapidAPI-Key
  envVar: RECIPE_API_KEY

baseUrl: https://api.recipes.example.com/v2

trustScore:
  source: 8.0
  tier: paid_structured

idProps: [title, id, category, source]

persist: true

endpoints:
  - name: searchRecipes
    path: /search
    method: GET
    params:
      type: public
    searchParam: q
    pagination:
      type: offset
      param: from
      responsePaths:
        results: hits
        totalResults: count
      itemsPerPage: 20
      maxPages: 5
    fieldTransforms:
      image:
        type: prefix
        value: "https://images.recipes.example.com"
    schemaMapper:
      - title: recipe.label
      - image_url: recipe.image
      - description: recipe.cuisineType
      - calories: recipe.calories
      - ingredientLines: recipe.ingredientLines

schemas:
  - key: recipe
    description: "Recipes, cooking, food preparation instructions"
    fields:
      title: String
      image_url: String
      description: String
      calories: Number
      ingredientLines: "[String]"
```

### Step 3 — Set the env var

```bash
export RECIPE_API_KEY=your-key-here
```

### Step 4 — Start (or let hot reload detect it)

If the engine is already running with hot reload enabled, the new plugin is picked up automatically:

```
Plugin file added  { file: "recipes/plugin.yaml" }
Plugin loaded      { plugin: "recipes", version: "1.0.0" }
Plugin registry reloaded  { result: { added: ["recipes"], removed: [], modified: [] } }
```

Otherwise, restart the engine:

```bash
npm run dev
```

### Step 5 — Search

```
GET /api/search?q=pasta
```

The engine now fans out to TMDB, Google, **and Recipes** in parallel. Recipe results appear alongside all other results.

### Step 6 — Iterate

Edit `plugins/recipes/plugin.yaml` to adjust fields, add endpoints, or change pagination. Save the file — the engine reloads within 300ms. No restart needed.
