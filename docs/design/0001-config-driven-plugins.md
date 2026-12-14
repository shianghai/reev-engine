Status: done

# Plan: Config-Driven Plugin Architecture with Hot Reload

## TL;DR

Replace the hardcoded API integration system (`api_categories.ts`, static schema registry, typed `CategoryKey` union) with a **YAML-based plugin system**. Each API integration is a self-contained YAML manifest in a `plugins/` directory. A `GenericApiWrapper` interprets the config at runtime, handling auth (API key, bearer, basic, OAuth2 with automatic token refresh), request construction, response parsing, pagination, field transforms, and optional AI enrichment. Schemas are defined declaratively in the manifest. A file watcher enables hot reload — new/modified plugins take effect without restart.

---

## Plugin Manifest Format (YAML)

```yaml
# plugins/tmdb/plugin.yaml
name: tmdb
displayName: The Movie Database
version: 1.0.0

auth:
  type: query_param          # query_param | bearer | header | basic | oauth2 | none
  paramName: api_key         # param/header name
  envVar: TMDB_API_KEY       # env var holding the key

baseUrl: https://api.themoviedb.org/3

trustScore:
  source: 9.0
  tier: paid_community

idProps: [title, id, category, source]

# Whether to save search results to the database (default: true)
# Set to false to use this plugin as a pass-through / live-only source
persist: true

# Optional: lookup tables fetched once and cached (e.g., genre ID → name)
lookups:
  genres:
    path: /genre/movie/list
    params:
      language: en-US
    responsePath: genres        # path to array in response
    keyField: id               # field to use as lookup key
    valueField: name           # field to use as lookup value

endpoints:
  - name: searchMovie
    path: /search/movie
    method: GET
    params:
      language: en-US
      include_adult: "false"
    searchParam: query            # query string param name for the search term
    pagination:
      type: page                  # page | offset | cursor
      param: page                 # request param name
      responsePaths:
        totalPages: total_pages
        currentPage: page
        results: results

    fieldTransforms:
      poster_path:
        type: prefix
        value: "https://image.tmdb.org/t/p/original"
      genre_ids:
        type: lookup_map
        lookup: genres

    schemaMapper:
      - title: title
      - image_url: poster_path
      - description: overview
      - release_date: release_date
      - vote_average: vote_average
      - vote_count: vote_count
      - original_language: original_language
      - popularity: popularity
      - genre_ids: genre_ids

  - name: searchPeople
    path: /search/person
    method: GET
    params:
      language: en-US
    searchParam: query
    pagination:
      type: page
      param: page
      responsePaths:
        totalPages: total_pages
        currentPage: page
        results: results
    fieldTransforms:
      profile_path:
        type: prefix
        value: "https://image.tmdb.org/t/p/original"
    schemaMapper:
      - title: name
      - image_url: profile_path
      - description: known_for_department

schemas:
  - key: movie
    description: "Films, movies, cinema — narrative or documentary"
    fields:
      title: String
      image_url: String
      description: String
      release_date: String
      vote_average: Number
      vote_count: Number
      original_language: String
      popularity: Number
      genre_ids: [String]

  - key: person
    description: "Actors, directors, crew members — people in entertainment"
    fields:
      title: String
      image_url: String
      description: String
      popularity: Number
```

```yaml
# plugins/google/plugin.yaml
name: google
displayName: Google Custom Search
version: 1.0.0

auth:
  type: query_param
  paramName: key
  envVar: GOOGLE_API_KEY

baseUrl: https://customsearch.googleapis.com

trustScore:
  source: 7.0
  tier: free
  aiEnriched: 8.0

idProps: [title, id, category, source]

persist: true

behavior:
  type: ai_enriched
  crawl:
    enabled: true
    concurrency: 5
  imageUrlFallback:
    sourcePath: [pagemap, cse_image, 0, src]
    fallbackFromMeta: ogImage

endpoints:
  - name: searchGoogle
    path: /customsearch/v1
    method: GET
    params:
      c2coff: "1"
    searchParam: exactTerms
    pagination:
      type: offset
      param: start
      responsePaths:
        results: items
        totalResults: [queries, request, 0, totalResults]
        nextPage: [queries, nextPage, 0, startIndex]
      itemsPerPage: 10
      maxPages: 10
      totalResultsType: string  # needs parseInt

    schemaMapper:
      - title: title
      - url: link
      - description: snippet
      - image_url: [pagemap, cse_image, 0, src]

schemas: []  # Uses dynamic AI-classified categories
```

```yaml
# plugins/spotify/plugin.yaml — OAuth2 example
name: spotify
displayName: Spotify
version: 1.0.0

auth:
  type: oauth2
  oauth2:
    grantType: client_credentials   # client_credentials | authorization_code
    tokenUrl: https://accounts.spotify.com/api/token
    clientIdEnvVar: SPOTIFY_CLIENT_ID
    clientSecretEnvVar: SPOTIFY_CLIENT_SECRET
    # Optional: scopes, audience, extra token request params
    scopes: ["user-read-private"]
    # For authorization_code grant:
    # authorizationUrl: https://accounts.spotify.com/authorize
    # redirectUri: http://localhost:3000/callback
    # refreshTokenEnvVar: SPOTIFY_REFRESH_TOKEN  # persisted refresh token
  # Token refresh behavior:
  # - Tokens are cached in-memory with TTL from the token response (expires_in)
  # - Automatic refresh when token expires or API returns 401
  # - For authorization_code: uses refresh_token to obtain new access_token
  # - For client_credentials: re-requests a new token
  # - Credential manager handles thread-safe token storage + refresh locking

baseUrl: https://api.spotify.com/v1

trustScore:
  source: 9.0
  tier: paid_community

idProps: [title, id, category, source]

# Live-only source — results returned to the client but not saved to MongoDB
persist: false

endpoints:
  - name: searchTrack
    path: /search
    method: GET
    params:
      type: track
      market: US
    searchParam: q
    pagination:
      type: offset
      param: offset
      responsePaths:
        results: [tracks, items]
        totalResults: [tracks, total]
        currentPage: [tracks, offset]
        nextPage: [tracks, next]
      itemsPerPage: 20
    schemaMapper:
      - title: name
      - description: [album, name]
      - image_url: [album, images, 0, url]

schemas:
  - key: track
    description: "Music tracks, songs, audio recordings"
    fields:
      title: String
      description: String
      image_url: String
      duration_ms: Number
      popularity: Number
```

```yaml
# plugins/example-basic-auth/plugin.yaml — Basic auth example
name: example_internal_api
displayName: Internal Search API
version: 1.0.0

auth:
  type: basic
  basic:
    usernameEnvVar: INTERNAL_API_USERNAME
    passwordEnvVar: INTERNAL_API_PASSWORD

baseUrl: https://internal.example.com/api

trustScore:
  source: 8.0
  tier: paid_community

idProps: [title, id, category, source]

endpoints:
  - name: searchDocuments
    path: /search
    method: GET
    searchParam: q
    pagination:
      type: page
      param: page
      responsePaths:
        totalPages: meta.total_pages
        currentPage: meta.page
        results: data
    schemaMapper:
      - title: name
      - description: summary

schemas: []
```

---

## Steps

### Phase 1: Plugin Manifest Types & Loader

1. **Create `src/plugins/types.ts`** — TypeScript interfaces for the YAML manifest structure: `PluginManifest`, `PluginEndpoint`, `PluginAuth`, `PluginOAuth2Config`, `PluginBasicAuthConfig`, `PluginPagination`, `PluginLookup`, `PluginFieldTransform`, `PluginSchema`, `PluginBehavior`. These mirror the YAML structure above. `PluginAuth.type` is a discriminated union: `'query_param' | 'bearer' | 'header' | 'basic' | 'oauth2' | 'none'`. OAuth2 config includes `grantType`, `tokenUrl`, `clientIdEnvVar`, `clientSecretEnvVar`, optional `scopes`, `authorizationUrl`, `redirectUri`, `refreshTokenEnvVar`. Basic auth config includes `usernameEnvVar`, `passwordEnvVar`. `PluginManifest.persist` is an optional boolean (default `true`) — when `false`, search results are returned to the client but not saved to MongoDB or cached in Redis.

2. **Create `src/plugins/manifest_validator.ts`** — Runtime validation for parsed YAML manifests. Validates required fields, enum values (`auth.type`, `pagination.type`), env var existence (warn if missing, mark plugin as disabled), endpoint structure, and schema field types. For `auth.type: oauth2`: validates `oauth2.grantType`, `tokenUrl` is a valid HTTPS URL, `clientIdEnvVar` and `clientSecretEnvVar` exist; for `authorization_code` grant, validates `authorizationUrl`, `redirectUri`, and `refreshTokenEnvVar`. For `auth.type: basic`: validates `usernameEnvVar` and `passwordEnvVar` exist. Returns `{ valid: boolean, errors: string[], warnings: string[] }`.

3. **Create `src/plugins/plugin_loader.ts`** — Scans the `plugins/` directory, reads `plugin.yaml` files, parses with `yaml` package, validates with manifest_validator, resolves env var references (`envVar` → actual value from `process.env`). Returns an array of validated `PluginManifest` objects. Handles gracefully: missing files, invalid YAML, missing env vars (plugin disabled with warning).

4. **Add `yaml` npm dependency** to `package.json`.

### Phase 1.5: Credential Manager

4a. **Create `src/plugins/credential_manager.ts`** — Centralized service for resolving and refreshing credentials across all auth types. Singleton, shared across workers via the main thread (workers request tokens via `parentPort` messages; main thread holds the token cache).

   **Responsibilities:**
   - **Static credentials** (`query_param`, `bearer`, `header`, `basic`): Resolves env vars at load time, caches the value. On hot reload, re-reads env vars (picks up rotated keys without restart).
   - **OAuth2 `client_credentials`**: Requests an access token from `tokenUrl` using client ID + secret. Caches the token with TTL from the `expires_in` response field (minus a 60-second safety buffer). On expiry or 401 response, automatically re-requests. Uses a mutex/lock to prevent concurrent refresh storms (multiple workers hitting 401 simultaneously → only one refresh, others await).
   - **OAuth2 `authorization_code`**: Uses a persisted refresh token (from `refreshTokenEnvVar`) to obtain new access + refresh tokens from `tokenUrl`. Stores the new refresh token back (writes to a `plugins/<name>/.credentials` file, gitignored). On expiry or 401, uses the refresh token. If the refresh token itself is expired/revoked, disables the plugin and logs an actionable error.
   - **Token storage**: In-memory `Map<pluginName, { accessToken, expiresAt, refreshToken? }>`. The `.credentials` file is only for persisting refresh tokens across restarts.
   - **Thread safety**: Main thread owns the token cache. Workers send `{ type: 'getToken', pluginName }` messages to main thread and await the response. This avoids race conditions and duplicate refreshes.
   - **Retry with refresh**: `GenericApiWrapper.search()` catches 401 responses, calls `credentialManager.refreshToken(pluginName)`, and retries the request once. If the retry also fails, propagates the error.

   **Interface:**
   ```typescript
   class CredentialManager {
     async getAuthHeaders(pluginName: string, authConfig: PluginAuth): Promise<Record<string, string>>
     async getAuthParams(pluginName: string, authConfig: PluginAuth): Promise<Record<string, string>>
     async refreshToken(pluginName: string): Promise<void>
     async invalidateToken(pluginName: string): Promise<void>
     async reloadCredentials(pluginName: string, authConfig: PluginAuth): Promise<void>
   }
   ```

### Phase 2: Dynamic Schema System

5. **Create `src/plugins/schema_builder.ts`** — Converts `PluginSchema.fields` (e.g., `{ title: "String", count: "Number" }`) into Mongoose `Schema` instances. Supports types: String, Number, Boolean, Date, `[String]` (arrays). Uses a type map: `{ String, Number, Boolean, Date, [String]: [String], [Number]: [Number] }`.

6. **Modify `src/types/ai.ts`** — Change `CategoryKey` from a hardcoded string union to `string`. Add a runtime validation function `isValidCategoryKey(key: string): boolean` that checks against the schema registry's current keys. Existing code using `CategoryKey` type continues to work (string is a superset).

7. **Modify `src/schemas/schema_registry.ts`** — Add methods:
   - `registerSchema(key: string, schema: Schema, description: string)` — adds to registry at runtime
   - `unregisterSchema(key: string)` — removes from registry
   - `clearDynamicSchemas()` — removes all plugin-loaded schemas (preserving built-in ones if desired)
   - `isRegistered(key: string): boolean`
   - Keep existing `getCategoryList()`, `getCategoryFields()`, `getCategoryKeys()` working — they already read from the registry object, so dynamic entries appear automatically.
   - Mark built-in schemas vs plugin schemas to prevent plugins from overwriting built-ins accidentally.

### Phase 3: Generic API Wrapper

8. **Create `src/plugins/generic_wrapper.ts`** — A new class `GenericApiWrapper extends ApiWrapper` that implements all 6 abstract methods purely from config:

   - **`constructor(apiKey, baseUrl, query, endpointConfig, pluginConfig)`** — receives the full plugin manifest + specific endpoint config for this task.

   - **`search(endpointName, page)`** — Builds URL from `baseUrl + endpoint.path`. Resolves auth via `CredentialManager`:
     - `query_param`: adds `?paramName=value` to URL
     - `bearer`: adds `Authorization: Bearer <token>` header
     - `header`: adds `<paramName>: <value>` header
     - `basic`: adds `Authorization: Basic <base64(user:pass)>` header
     - `oauth2`: calls `credentialManager.getAuthHeaders(pluginName)` → adds `Authorization: Bearer <accessToken>` header
     - `none`: no auth added
     
     Adds search term via `endpoint.searchParam`. Adds pagination param. Adds static `endpoint.params`. Makes axios GET/POST request. On 401 response: calls `credentialManager.refreshToken(pluginName)`, retries once. If retry fails, calls `handleError()`.

   - **`parseResponse(response, schemaMapper)`**:
     - For `behavior.type === 'standard'` (default): Extract results array via `pagination.responsePaths.results` path. Apply `fieldTransforms` (URL prefix, lookup maps). Return `{ results, currentPage, totalPages }`.
     - For `behavior.type === 'ai_enriched'`: Extract results array. For each result, crawl page via `PageCrawler.crawl(link)`. Run `AIService.classifyAndExtract()`. Attach `_classifiedCategory`, `_extractedData`, `_aiContext`. Handle image fallback from crawled meta. Return enriched results. Reuse existing `PageCrawler` and `AIService` classes directly.

   - **`getTotalPages(response)`** — Extract via `responsePaths.totalPages`. If `totalResultsType: 'string'`, parseInt. If `itemsPerPage` set, compute `Math.ceil(total / itemsPerPage)`. Cap at `maxPages` if set.

   - **`getCurrentPage(response)`** — Extract via `responsePaths.currentPage`.

   - **`getNextPage(response)`** — If `responsePaths.nextPage` defined, extract it. Else compute `currentPage + 1`.

   - **`handleError(error)`** — Generic error logging with plugin name context. For 401 errors, logs auth failure and plugin name. No crash.

   - **Lookups**: On first `search()` call, fetch all `lookups` endpoints (using credentials from `CredentialManager` for authenticated lookup requests), cache results in a Map. Apply during `fieldTransforms` with `type: lookup_map`.

9. **Modify `src/processors/api_processor.ts`** — Instead of always doing `new apiModule.default(apiKey, baseUrl, query)`, check if the task includes `pluginConfig`. If yes, instantiate `GenericApiWrapper(apiKey, baseUrl, query, endpointConfig, pluginConfig)` instead of dynamic-importing a module. If no pluginConfig (legacy path), fall back to dynamic import. This ensures backwards compatibility during migration. When `pluginConfig.persist === false`, skip the `saveResponse()` call and `PhraseCache` update — instead, post parsed results back to the main thread via `parentPort.postMessage({ type: 'results', data })` so they can be included in the search response without touching the database.

### Phase 4: Plugin Registry & Engine Integration

10. **Create `src/plugins/plugin_registry.ts`** — Central registry holding loaded plugins. Provides:
    - `loadAll()` — calls PluginLoader, registers schemas via schema_builder + schema_registry, initializes credentials via CredentialManager (pre-fetches OAuth2 tokens), stores plugin configs
    - `getApiCategories()` — returns plugin configs in the same shape as the old `API_CATEGORIES` (or a compatible shape), so the engine can iterate them
    - `reload()` — re-scans plugins/, diffs with current state, re-resolves credentials for modified plugins (picks up rotated keys/secrets), returns `{ added: [], removed: [], modified: [] }`
    - `getPluginConfig(apiName)` — returns full manifest for a specific API (passed to workers)

11. **Modify `src/engine/reev_engine.ts`**:
    - `init()` — call `PluginRegistry.loadAll()` instead of importing `API_CATEGORIES`. Create worker pools from plugin configs.
    - `search()` — iterate plugin registry's API list instead of `API_CATEGORIES`. Include `pluginConfig` in `WorkerTask` so workers can instantiate `GenericApiWrapper`.
    - `reloadPlugins()` — new method: calls registry.reload(), diffs changes, drains removed/modified pools, creates new pools. In-flight searches continue with old config. New searches use new config.
    - For `persist: false` plugins: collect live results from worker messages in-memory (keyed by `searchId`), merge them with DB results in the search response. Clean up after search completes or times out.

12. **Modify `src/types/engine.ts`** — Extend `WorkerTask` interface to include optional `pluginConfig` field (the serialized endpoint + plugin config needed by GenericApiWrapper). Add `persist` boolean to the task so workers know whether to save or stream back results.

13. **Modify `src/config.ts`** — Add `PLUGINS_DIR` config option (default: `./plugins`). Add `PLUGINS_HOT_RELOAD` boolean (default: `true`).

### Phase 5: Hot Reload

14. **Create `src/plugins/plugin_watcher.ts`** — Uses `chokidar` (or `fs.watch`) to watch the `plugins/` directory for changes to `plugin.yaml` files. On change:
    - Debounce (300ms) to batch rapid saves
    - Call `PluginRegistry.reload()`
    - For added plugins: register schemas, create worker pools
    - For removed plugins: unregister schemas, drain and destroy worker pools (after in-flight searches complete)
    - For modified plugins: unregister old schemas, register new schemas, drain old pools, create new pools
    - Log all changes clearly

15. **Add `chokidar` npm dependency** to `package.json`.

16. **Modify `src/index.ts`** — After engine init, start the plugin watcher if `PLUGINS_HOT_RELOAD` is true. Wire watcher events to `engine.reloadPlugins()`. Ensure graceful shutdown stops the watcher.

### Phase 6: Migration

17. **Create `plugins/tmdb/plugin.yaml`** — Migrate the existing TMDB configuration from `api_categories.ts` into the YAML manifest format (as shown above). Include the genre lookup.

18. **Create `plugins/google/plugin.yaml`** — Migrate the existing Google configuration. Include `behavior.type: ai_enriched` with crawl config.

19. **Deprecate `src/data/api_categories.ts`** — Once plugins are working, this file becomes unused. Keep it temporarily as reference, then delete.

20. **Deprecate `src/wrappers/` directory** — The TMDB and Google wrapper classes are replaced by `GenericApiWrapper` + config. Keep as reference until fully validated, then delete.

---

## Relevant Files

### New files to create:
- `src/plugins/types.ts` — Plugin manifest TypeScript types (includes `PluginOAuth2Config`, `PluginBasicAuthConfig`)
- `src/plugins/manifest_validator.ts` — YAML manifest validation (validates OAuth2/basic auth fields)
- `src/plugins/plugin_loader.ts` — Scans plugins/ dir, parses YAML
- `src/plugins/credential_manager.ts` — Centralized auth credential resolution, caching, and OAuth2 token refresh
- `src/plugins/schema_builder.ts` — Builds Mongoose schemas from JSON field defs
- `src/plugins/generic_wrapper.ts` — Config-driven `ApiWrapper` implementation (delegates auth to CredentialManager)
- `src/plugins/plugin_registry.ts` — Central plugin state + API category generation
- `src/plugins/plugin_watcher.ts` — File watcher for hot reload
- `src/plugins/index.ts` — Barrel exports
- `plugins/tmdb/plugin.yaml` — TMDB plugin manifest
- `plugins/google/plugin.yaml` — Google plugin manifest
- `.gitignore` update — Add `plugins/**/.credentials` pattern

### Files to modify:
- `src/types/ai.ts` — `CategoryKey` from union to `string` + runtime validator
- `src/types/engine.ts` — Add `pluginConfig` to `WorkerTask`
- `src/schemas/schema_registry.ts` — Add `registerSchema()`, `unregisterSchema()`, `clearDynamicSchemas()`
- `src/engine/reev_engine.ts` — Use plugin registry instead of `API_CATEGORIES`; add `reloadPlugins()`
- `src/processors/api_processor.ts` — Instantiate `GenericApiWrapper` when `pluginConfig` present
- `src/config.ts` — Add `PLUGINS_DIR`, `PLUGINS_HOT_RELOAD` config options
- `src/index.ts` — Initialize plugin system and watcher on boot
- `package.json` — Add `yaml` and `chokidar` dependencies

### Files to reference (patterns to reuse):
- `src/classes/api_wrapper.ts` — Abstract class contract for `GenericApiWrapper` to extend
- `src/classes/page_crawler.ts` — Reuse directly in AI-enriched mode
- `src/services/ai_service.ts` — Reuse `classifyAndExtract()` in AI-enriched mode
- `src/utils/schema_utils.ts` — Reuse `getSchemaData()` (downstream schema mapping unchanged)
- `src/wrappers/movies/tmdb/tmdb.ts` — Reference implementation for standard REST pattern
- `src/wrappers/google/google.ts` — Reference implementation for AI-enriched pattern

---

## Verification

1. **Unit tests for manifest_validator** — Valid manifest passes; missing required fields fail; invalid enum values fail; missing env var produces warning
2. **Unit tests for schema_builder** — Constructs correct Mongoose schemas from field definitions; handles all supported types; rejects unknown types
3. **Unit tests for GenericApiWrapper** — Mock axios; standard mode correctly builds URLs, adds auth (all 6 types), parses paginated responses, applies field transforms (prefix, lookup_map); verify 401 → refresh → retry flow
4. **Unit tests for plugin_loader** — Discovers YAML files in plugins/; skips invalid manifests; resolves env vars
4a. **Unit tests for credential_manager** — Static credential resolution; OAuth2 client_credentials token fetch + caching + refresh on expiry; OAuth2 authorization_code refresh token flow; basic auth Base64 encoding; concurrent refresh deduplication (mutex); 401 invalidation triggers refresh
5. **Integration test: TMDB via plugin** — Load TMDB plugin manifest, run a search query, verify results match existing TMDB wrapper output
6. **Integration test: Google via plugin** — Load Google plugin manifest, verify AI enrichment pipeline activates, results match existing Google wrapper output
7. **Hot reload test** — Start engine, add a new plugin YAML, verify it's picked up without restart; modify a plugin, verify changes take effect; remove a plugin, verify it's unregistered
8. **Regression test** — Existing search integration tests (`src/api/__tests__/search.integration.test.ts`) continue to pass with plugin-loaded APIs
9. **Persist=false test** — Configure a plugin with `persist: false`, run a search, verify results appear in the response but nothing is written to MongoDB or Redis phrase cache. Verify that after the search, no in-memory results linger (cleanup).

---

## Decisions

- **CategoryKey becomes `string`** — Required for plugins to define new categories without TypeScript compilation. Runtime validation via schema registry replaces compile-time checking. AI classification automatically uses whatever categories are registered.
- **Schema mapping stays downstream** — Both existing wrappers ignore `schemaMapper` in `parseResponse()`. The generic wrapper follows the same pattern: `saveResponse()` applies schema mapping via `getSchemaData()`. No change to the downstream pipeline.
- **Backwards compatibility during migration** — `api_processor.ts` checks for `pluginConfig` in the task. Present → GenericApiWrapper. Absent → legacy dynamic import. Both paths can coexist during migration.
- **Plugin isolation in workers** — GenericApiWrapper is instantiated fresh per worker task (same as current wrappers). No shared state. Thread-safe by design.
- **Env var resolution at load time** — Plugin manifests reference env vars by name. Values resolved when the plugin is loaded (and re-resolved on hot reload). Missing env vars disable the plugin with a warning.
- **Lookups are cached per worker lifecycle** — Genre-like lookups are fetched once when a worker first processes a task for that plugin and cached for the worker's lifetime. On hot reload, new workers get fresh lookups.
- **OAuth2 tokens are managed centrally** — The `CredentialManager` singleton on the main thread owns all tokens. Workers request tokens via IPC messages to avoid race conditions. Only one refresh happens at a time per plugin (mutex). Tokens are cached with TTL = `expires_in - 60s` safety buffer.
- **Refresh tokens are persisted** — For `authorization_code` grants, refresh tokens are written to `plugins/<name>/.credentials` (gitignored). This survives server restarts without requiring the user to re-authorize. The file contains only the encrypted refresh token, never the access token.
- **401 triggers automatic retry** — `GenericApiWrapper.search()` catches 401 responses, requests a fresh token from `CredentialManager`, and retries the request exactly once. This handles token expiry mid-search gracefully.
- **Basic auth credentials are Base64-encoded at resolution time** — The `Authorization: Basic <base64>` header is computed once when credentials are resolved and cached until hot reload re-resolves them.
- **`persist` defaults to `true`** — Existing behavior preserved. When `persist: false`, the worker skips `saveResponse()` and `PhraseCache.updateCache()`, instead posting parsed results back to the main thread. The engine collects these live results in-memory per `searchId` and merges them with DB results in the response. This enables pass-through integrations (e.g., rate-limited paid APIs where caching is unwanted, or real-time data sources). Live results are cleaned up when the search completes or times out.

## Further Considerations

1. **Complex pagination (cursor-based)** — The initial design supports page-based and offset-based pagination (covers TMDB and Google). Cursor-based pagination (common in modern APIs like Spotify, GitHub) would need an additional pagination type in the manifest. Recommend: add `cursor` type support in the initial implementation since it's low additional effort.

2. **Plugin validation CLI tool** — A `npx reev-validate-plugin plugins/spotify/plugin.yaml` command would help plugin authors validate their manifests before deployment. Recommend: nice-to-have, defer to follow-up.

3. **OAuth2 PKCE flow** — For public clients (no client secret), the Authorization Code flow with PKCE is recommended. Could be added as `grantType: authorization_code_pkce` in a future iteration if browser-based authorization UIs are needed.

4. **Credential encryption at rest** — Currently `.credentials` files store refresh tokens in plaintext (gitignored). A future enhancement could encrypt them using a master key from an env var (`REEV_CREDENTIALS_KEY`). Low priority since these files are local and gitignored.
