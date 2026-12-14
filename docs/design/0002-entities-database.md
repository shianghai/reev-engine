Status: in-progress

# Plan — Entities Database: Canonical Names, Raw Search Archive, Identity Dedupe

> Turns `reevitems` from a bag of search results into an **entities** database.
> Scope: the persisting search paths (`GET /api/search`, `POST /api/admin/search` with
> `save: true`). The live paths (`GET /api/search/direct`, admin preview with
> `save: false`) gain canonical names in their output but write nothing.
>
> **See also `plan-searchLatency.prompt.md`**, which audits the production request
> path and revises §4.2, §4.4, §6.2, §7, §10 and §11 below to keep this work off
> the critical path. Where the two disagree, the latency addendum wins.

---

## 1. Why

Three problems in the current design, all visible in the code today:

**Results are not entities.** `reevitems` stores one document per *sighting*. Search
"iphone 17 pro" twice and Google returns the same page under a different title;
`constructId` hashes google's `idProps: [title, url, source]`, so the retitled page
gets a different `id` and lands as a second document. The collection grows with
duplicates that no consumer can collapse.

**Names are display text, not identity.** `name_extraction_stage.ts` resolves a
display name from `_extractedData.name` → the manifest's `name` mapping → `name` /
`title` / `full_name`. For TMDB that yields `"Avatar"`. For Google it yields whatever
the page's `<title>` says — `"Buy iPhone 17 Pro Max 512GB | Free Delivery — ShopName"`.
`canonicalName` exists on the schema but `reserved_fields_stage.ts` hard-codes it to
`null`. Nothing has ever populated it.

**Raw responses are discarded.** `parseResponse` maps upstream JSON through
`schemaMapper` and the original is dropped. A better extractor shipped tomorrow
cannot be re-run over yesterday's results — the only way to improve historical data
is to re-query every source, paying the API cost again.

**Rendering is per-source guesswork.** Each plugin's `schemaMapper` names fields
however it likes. `golly` has no `description` at all; `tmdb`'s movie endpoint maps
`description: overview`, its people endpoint maps `description: known_for_department`.
A UI cannot render "an item" without a per-source special case.

---

## 2. What changes

| # | Change | Surface |
|---|--------|---------|
| A | **Core entity fields** — `name`, `description`, `imageUrl`, `url` promoted to entity columns, enforced at plugin creation | validator + pipeline stage |
| B | **Canonicalization stage** — deterministic normalizer + capped AI fallback → `canonicalName`, `aliases`, `canonicalKey` | `commons/pipeline/stages/` |
| C | **Identity keys** — a resolved set of unique identifiers per item, used for dedupe | `commons/entity/` (new) |
| D | **`reevitems` → `entities`** — renamed collection, new fields, backfill script | schema + repository + migration |
| E | **`searchresultitem`** — verbatim raw upstream archive with search metadata | new collection + write on persist path |
| F | **Dedupe on write** — identity match → update **names only**, never insert | `mongo_utils.saveResponse` |

---

## 3. A — Core entity fields

No new abstraction and no new subdocument. Four fields are **promoted to columns on
the entity itself**, and the plugin validator makes every source supply them.

### 3.1 The columns

```ts
// entities — top level, alongside the existing `name`
name:        String   // already exists, set by name_extraction_stage
description: String   // new
imageUrl:    String   // new
url:         String   // new
```

That is the whole contract. An entity has `name`, `description`, `imageUrl`, `url`,
so a basic UI can render any item from any source — current or future — without
knowing its category or which plugin produced it.

Column names are camelCase, matching the existing entity columns (`sourceName`,
`trustTier`, `canonicalName`, `fetchedAt`). Manifests keep the snake_case
`schemaMapper` convention (`image_url`); the resolver bridges the two.

**These stay in `itemInfo` as well.** The duplication is deliberate: the category
sub-schemas validate against those keys, and `quality/consensus.comparableFields`
reads `title`/`name`/`url` out of `itemInfo` for cross-source agreement. Removing
them would break both for a few bytes. `itemInfo` remains the category-specific
payload; the four columns are the source-agnostic projection of it.

### 3.2 No new manifest surface

An earlier draft proposed an optional `bio:` block per endpoint. Dropped — that is
what `schemaMapper` already does. A source whose field is named differently maps it
under the conventional key, exactly as they do today:

```yaml
schemaMapper:
  - name: title            # tmdb already does this
  - description: overview  # …and this
  - image_url: poster_path
  - url: link              # google already does this
```

So the contract adds **zero** new manifest syntax. It only makes the existing
convention mandatory and checked.

### 3.3 Resolution ladder (`core_fields_stage`)

Per item, per field, first hit wins:

1. `_extractedData.<field>` — AI extraction output (ai_enriched sources)
2. The endpoint's `schemaMapper` mapping for the conventional key
3. Conventional aliases on the mapped output —
   `description` ← `overview` / `snippet` / `summary`;
   `imageUrl` ← `image_url` / `poster_path` / `thumbnail_url`;
   `url` ← `link` / `product_url` / `display_url`
4. Bare item fields of the same names — covers custom transformers
   (`preserveItemShape`, e.g. `golly`), which bypass `schemaMapper` entirely
5. For `name` only: `_name` from `name_extraction_stage`, which already owns name
   resolution including its AI fallback

Emits transport fields `_description`, `_imageUrl`, `_url`; `_name` is already set
upstream. All four are lifted onto document columns by `extractEntityFields` in
`mongo_utils.ts`, which does exactly this for `name` today.

Runs immediately after `name_extraction_stage`. Kept as its own stage rather than
folded into it so the existing `extract-name` tests and its AI-fallback logic are
untouched; the two can be merged later if the split stops earning its keep.

### 3.4 Validator enforcement — at plugin creation

The checks live in `validateManifest`, so they run on every path that creates or
edits a plugin: `POST /api/admin/plugins`, `PUT /api/admin/plugins/:name`, the
portal's live `POST /api/admin/plugins/validate`, and the engine's own load-time
validation. Errors block the save; warnings render separately in the portal.

| Field | Standard source | `ai_enriched` source |
|---|---|---|
| `name` | **error** if unresolvable | warning — AI extraction supplies it at runtime |
| `url` | warning | warning |
| `description` | warning | warning |
| `imageUrl` | warning | warning |

Only `name` is an error, and only for standard sources. That is deliberate: it is
the one field with no runtime fallback, and erroring on the other three would make
**every currently shipped plugin fail validation** — `tmdb` maps no `url` at all,
`golly` maps no `description`. Both are real gaps worth fixing (§15), but a
validator that rejects the existing plugin set is a validator people disable.

Phase 4 promotes `url` and `description` to errors once the shipped manifests are
clean — the same staged tightening §11 already uses.

Implementation reuses the existing `RESERVED_ENTITY_MAPPER_FIELDS` set (currently
`{name, subcategory}`) and `warnUnknownMapperFields`, rather than adding a parallel
mechanism.

> **Known gap this surfaces:** `golly` maps no `description`. Fix by adding
> `description: title` or a real summary field to its three endpoints, or accept the
> warning.

---

## 4. B — Canonicalization stage

New stage `commons/pipeline/stages/canonical_name_stage.ts`, inserted **before**
`typeExtractionStage`:

```
extract-name → core-fields → canonical-name → extract-type → reserved-fields
```

Ordering matters: `extract-type` classifies from the entity name, and it classifies
a clean name far better than a marketing headline.

### 4.1 Deterministic normalizer (no AI)

`commons/entity/normalize_name.ts` — pure, table-tested:

1. Unicode NFKC, strip zero-width and control chars, collapse whitespace.
2. **Split on separators** `|` `–` `—` `·` `»` `::` and ` - ` (spaced hyphen only —
   never inside a hyphenated word). Drop a trailing segment when it:
   - matches the item's own `displayLink` / URL host (`google` maps `display_url`),
   - or matches a site-suffix stop-list (`Wikipedia`, `YouTube`, `Amazon.com`,
     `IMDb`, `Official Site`, `Home`, `Buy Online`, `Free Shipping`, …).
3. **Strip leading marketing prefixes**: `Buy `, `Shop `, `Best `, `Top \d+ `,
   `Cheap `, `Official `.
4. **Strip noise brackets**: `[HD]`, `(Official Video)`, `(Official Music Video)`,
   `(4K)`, `(Review)`. Year parentheticals `(2024)` are **kept** — they disambiguate
   films.
5. Trim dangling punctuation and connector words.
6. If the whole string is uppercase and > 1 word, title-case it.
7. Reject the result if it is empty, < 2 chars, or lost > 70% of the original
   length — fall back to the input.

Output confidence:

| Condition | `canonicalNameConfidence` | `needsAi` |
|---|---|---|
| Input already clean (≤ 6 tokens, no separators) | `1.0` | no |
| A rule fired, result ≤ 6 tokens | `0.9` | no |
| A rule fired, result still > 8 tokens or still contains a separator | `0.5` | **yes** |
| Nothing resolved | — | **yes** |

### 4.2 AI fallback — batched and hard-capped

Only for `needsAi` items, only when `ctx.aiEnabled`, only while
`!budgetExhausted(ctx)`.

**One call per batch, not per item.** The existing stages call `extract()` once per
item; for canonicalization that is wasteful when a page yields 10 noisy titles. Send
up to `CANONICAL_AI_BATCH` (default 10) numbered names in a single call:

```ts
const BatchSchema = z.object({
    items: z.array(z.object({
        index: z.number().int(),
        canonicalName: z.string().min(1),
        aliases: z.array(z.string()).default([]),
        confidence: z.number().min(0).max(1),
    })),
});
```

Instruction: *"For each numbered title, return the shortest complete proper name a
person would search for — the entity itself, stripped of site names, marketing copy
and calls to action. Also list any other names for the same entity present in the
title."*

Results merged by `index`. A missing or out-of-range index is ignored, never
guessed. Reuses `services/ai/extract.ts` — so it inherits the Redis cache, the token
bucket, the circuit breaker and the Zod retry loop for free.

New config in `commons/config.ts`:

```ts
CANONICAL_AI_ENABLED: optional('CANONICAL_AI_ENABLED', 'true') === 'true',
CANONICAL_AI_BATCH:   optionalInt('CANONICAL_AI_BATCH', 10),
CANONICAL_REVIEW_THRESHOLD: optionalFloat('CANONICAL_REVIEW_THRESHOLD', 0.7),
```

### 4.3 Transport output

```
_canonicalName         (already in PIPELINE_FIELDS)
_aliases               (already in PIPELINE_FIELDS) — [raw name, …AI aliases], deduped
_canonicalKey          (new) — normaliseKey(canonicalName)
_canonicalConfidence   (new)
```

`_canonicalKey` reuses `normaliseKey` from `quality/consensus.ts` — the same
lowercase / strip-punctuation / collapse-whitespace function the consensus pass
already groups by, so grouping stays consistent across the two systems.

If `_canonicalConfidence < CANONICAL_REVIEW_THRESHOLD` and `_status` is currently
`ok`, downgrade to `needs_review`. The admin portal already filters on
`review.state` and `status`.

`reserved_fields_stage.ts` keeps its defaults; it only fills what nothing else set,
so it needs no change beyond adding the two new keys.

### 4.4 Efficiency note — optional merge

`extract-type` also makes one AI call per item, from the *same* name. For
`ai_enriched` sources these two stages can be collapsed into a single extraction
returning `{ canonicalName, aliases, subcategory, confidence }` — roughly halving AI
calls on the Google path and freeing budget inside `PIPELINE_BUDGET_MS` (8s).

**Revised — merge is in scope.** `classifyAndExtract` already makes two LLM calls
per item on the Google path, and 20 calls through a `burst 10 / refill 3-per-sec`
token bucket is ~7s of pure rate-limit queueing before per-call latency (see
latency addendum L8). Adding a third call per item is not affordable. Ship the
merged single extraction — `{ canonicalName, aliases, subcategory, confidence }` —
so the change is a net *reduction* against today's cost rather than an addition.

Additionally, the AI fallback is gated by a new `PIPELINE_SYNC_BUDGET_MS`
(~1200ms) rather than the full `PIPELINE_BUDGET_MS`. Items that overflow it are
persisted with their deterministic name and `status: 'needs_review'`, and a
message is queued to `reev.entity.enrich`; a background worker applies the AI
result as a **names-only update** — the same update shape §8.1 already defines,
so no new write path. Canonicalization is enrichment, not retrieval.

---

## 5. C — Identity keys

`commons/entity/identity.ts` — the thing "unique identifiers" means concretely.

```ts
export function resolveIdentityKeys(
    doc: { itemInfo: Record<string, unknown>; url?: string; category: string;
           canonicalKey?: string; sourceName: string },
): string[];
```

Emits a namespaced, normalized set in descending strength:

| Key | Built from | Strength |
|---|---|---|
| `url:<canonical url>` | the entity's `url` column (falling back to `itemInfo.url` / `link`) — lowercase host, drop `www.`, drop scheme, drop trailing slash, **strip tracking params** (`utm_*`, `gclid`, `fbclid`, `ref`, `tag`, `mc_*`) | strong |
| `ext:<sourceName>:<id>` | `external_id` (golly), `id` (tmdb) | strong |
| `isbn:` `ean:` `gtin:` `doi:` `imdb:` | matching `itemInfo` fields when present | strong |
| `canon:<category>:<canonicalKey>` | canonical name + category | weak |

Two items **match** when they share any *strong* key, or when they share the weak
key **and** their categories are equal. Matching on the weak key alone across
categories is forbidden — "Mercury" the planet and "Mercury" the element must not
collapse.

Stored as `identityKeys: [String]` on the entity, with a **non-unique multikey
index**. Not unique: a unique multikey index would reject any document sharing a
single element with an existing one, which is stricter than the match rule and
breaks on empty arrays.

---

## 6. D — `reevitems` → `entities`

### 6.1 Files

| From | To |
|---|---|
| `commons/schemas/reev_item_schema.ts` | `commons/schemas/entity_schema.ts` |
| model `'reevitems'` | model `'entities'`, collection `entities` |
| `ReevItem` (types/engine.ts) | `Entity`, with `export type ReevItem = Entity` retained one release |

Call sites to update (verified by grep):

- `commons/utils/mongo_utils.ts:398-399` — model registration in `saveResponse`
- `commons/services/db_service.ts:2,58-60` — model resolution
- `commons/processors/api_processor.ts:7,163` — schema import + `saveResponse` arg
- `commons/engine/reev_engine.ts:336-338` — consensus DB pass model lookup
- `api/admin/items.ts:82-83` — the admin portal's dedicated read-only connection
- Docs: `ARCHITECTURE.md:375`, `CODEBASE.md:76,98`, `PLUGINS.md`,
  `manifest_validator.ts:119`

### 6.2 New/changed fields

```ts
// added
description: String                                       // promoted core field
imageUrl: String                                          // promoted core field
url: String                                               // promoted core field
identityKeys: [String]                                    // multikey index
canonicalKey: String                                      // index
canonicalNameConfidence: Number                           // 0–1
lastSeenAt: Date                                          // bumped on a names-only match
searchPhraseKey: String    // normalised searchPhrase — replaces the $regex read (addendum L3)

// changed
canonicalName: String    // was hard-defaulted null; now populated by the stage
aliases: [String]        // was always []; now accumulates observed names
```

New indexes:

```js
EntitySchema.index({ identityKeys: 1 });
EntitySchema.index({ canonicalKey: 1 });
EntitySchema.index({ category: 1, canonicalKey: 1 });
// Serves the search read's filter + sort + pagination from one index, with no
// in-memory sort. Replaces the unanchored $regex scan — addendum L3.
EntitySchema.index({ searchPhraseKey: 1, 'quality.overall': -1, _id: -1 });
```

Everything else — `quality`, `review`, `trustScore`, `trustTier`, `itemInfo`,
the six-attribute scorer, the consensus pass — is untouched.

### 6.3 Migration strategy — new collection + backfill

`entities` is created fresh; `reevitems` is left in place and read-only until
cutover. Rollback is a config flip, not a restore.

`scripts/migrate_entities.mjs`:

1. Create `entities` and its indexes.
2. Stream `reevitems` in batches of 500 (`.find().batchSize(500).lean()`).
3. Per doc: resolve the four core fields (ladder §3.3 over the persisted
   `itemInfo`), run the
   **deterministic normalizer only** — no AI calls in a backfill — and resolve
   `identityKeys`.
4. Group by identity within the batch and against `entities`; first sighting
   inserts, subsequent ones merge names into `aliases` only.
5. Report: docs read, entities written, collapse ratio, docs with no resolvable
   name (these are the ones needing manual review).

Flags: `--dry-run` (default), `--commit`, `--limit N`, `--since <date>`.
Idempotent — re-running matches on `identityKeys` and merges rather than
duplicating.

No `searchresultitem` records are synthesized for historical data; the raw
responses never existed. The archive starts at cutover.

---

## 7. E — `searchresultitem`

A verbatim archive of what each source returned, so a future service can re-extract
without re-querying.

```ts
const SearchResultItemSchema = new Schema({
    // ── what search produced it ──
    searchId:        { type: String, index: true },
    searchPhrase:    { type: String, index: true },
    // ── where it came from ──
    sourceName:      String,   // plugin name, e.g. 'google'
    sourceDisplayName: String,
    sourceUrl:       String,
    sourceEndpoint:  String,   // e.g. 'searchGoogle'
    page:            Number,   // upstream page number
    position:        Number,   // index within that page — preserves source ranking
    requestUrl:      String,   // resolved request URL, secrets redacted
    // ── the payload ──
    raw:             Schema.Types.Mixed,   // verbatim upstream item, unmodified
    rawHash:         { type: String, unique: true },  // sha256 of canonical JSON
    // ── what became of it ──
    identityKeys:    [String],
    entityId:        { type: String, default: null },  // entities.id
    resolution:      { type: String, enum: ['new','matched','skipped','pending'], default: 'pending' },
    // ── reprocessing ──
    processedAt:     { type: Date, default: null },
    reprocessCount:  { type: Number, default: 0 },
    fetchedAt:       { type: Date, default: Date.now },
}, { timestamps: true });

SearchResultItemSchema.index({ processedAt: 1, fetchedAt: 1 });  // reprocessor queue scan
SearchResultItemSchema.index({ entityId: 1 });
SearchResultItemSchema.index({ sourceName: 1, searchPhrase: 1 });
```

**`rawHash`** is `sha256` over the canonical (sorted-key) JSON of
`{ sourceName, sourceEndpoint, raw }`. Unique, so replaying a page — which the
`PhraseCache` resume logic makes likely — is idempotent rather than duplicating.

**Write path — off the critical path.** An inline raw insert would sit between the
entity write and the `saved` event the API is waiting on. Instead the worker
**publishes the raw batch to a `reev.raw.archive` RabbitMQ queue** (a publish is a
local buffer write, sub-millisecond) and a separate archiver consumer performs the
insert and back-fills `entityId` + `resolution`.

Durability comes from the broker rather than from write ordering, and `rawHash`
unique still makes replay idempotent. A raw record whose entity link never arrives
stays `resolution: 'pending'` — exactly the state the reprocessor is built to pick
up.

*(Earlier drafts of this plan wrote raw-first, inline, for durability. See latency
addendum P1 for why that ordering was wrong for a production search endpoint.)*

**Retention.** Optional TTL index on `fetchedAt`, driven by
`RAW_RESULTS_TTL_DAYS` (default `0` = keep forever). Raw pages are small; keeping
them is the point.

**Which paths write it.** The persisting worker path only. The live/direct path is
explicitly non-persisting and stays that way. The admin **preview → Save** flow
(`api/admin/items.ts insertItem`) writes a raw record too, marked
`resolution: 'new'`, so an operator-approved item still has provenance.

---

## 8. F — Dedupe on write

Replaces the current `insertMany(docs, { ordered: false })` in `saveResponse`,
which silently swallows duplicate-key errors.

New `commons/entity/entity_repository.ts`:

```
persistBatch(docs) →
  1. intra-batch dedupe: fold docs sharing an identity key into one, merging names
     (prevents the bulkWrite from racing itself within a page)
  2. one query:  entities.find(
         { identityKeys: { $in: [...allKeys] } },
         { _id: 1, id: 1, identityKeys: 1, canonicalName: 1,
           canonicalNameConfidence: 1, aliases: 1, 'review.state': 1 })
  3. partition into matched / unmatched (match rule from §5)
  4. bulkWrite:
       matched   → updateOne, NAMES ONLY
       unmatched → insertOne, full document
```

### 8.1 The names-only update

```js
{
  updateOne: {
    filter: { _id: existing._id },
    update: {
      $addToSet: {
        aliases:      { $each: [name, canonicalName, ...aliases].filter(unique-vs-existing) },
        identityKeys: { $each: newKeys },
      },
      ...(promoteCanonical ? { $set: { canonicalName, canonicalKey, canonicalNameConfidence } } : {}),
      $max: { lastSeenAt: fetchedAt },
    },
  },
}
```

**Nothing else is touched.** Not `itemInfo`, not `quality`, not `trustScore`, not
`review`, not `fetchedAt`. A human-approved entity cannot be silently overwritten by
a later crawl.

**Canonical promotion rule** — `promoteCanonical` is true only when:

- the existing `canonicalName` is `null`, **or**
- the new confidence exceeds the existing confidence **and** the existing
  `review.state` is not `approved` or `edited`.

A reviewer's decision always outranks an extractor's.

`identityKeys` grows on match. That means two entities that were separate can later
be discovered to share a key — a genuine merge. **Out of scope here**; the plan
leaves a `TODO` and a follow-on note for an entity-merge service. What this change
must not do is merge silently and lose data.

### 8.2 What this fixes, concretely

Google's `idProps: [title, url, source]` means a page whose `<title>` changed
produces a new `id` and a second document. After this change the `url:` identity key
matches, the second sighting updates names only, and the entity count stops
inflating. The same holds when two endpoints of the same plugin (golly's
`searchProducts` / `searchProductsAmazon`) return the same product.

**Cost:** one extra `find` per persisted batch. On the `{identityKeys: 1}` index
with an `$in` of ~10–20 keys this is a single index scan — well under the write it
replaces.

---

## 9. Where each path lands

| Path | Pipeline runs | Writes `entities` | Writes `searchresultitem` |
|---|---|---|---|
| `GET /api/search` | ✅ | ✅ | ✅ |
| `POST /api/admin/search` `save: true` | ✅ | ✅ | ✅ |
| `POST /api/admin/search` `save: false` (preview) | ✅ | ❌ | ❌ |
| Admin preview → **Save** (`POST /api/admin/items`) | — | ✅ | ✅ |
| `GET /api/search/direct` | ✅ | ❌ | ❌ |

The pipeline runs on every path because `api_processor.ts` calls
`pipeline.run(...)` in both the persist listener (line ~145) and the paginated
portion (line ~295). So preview and direct search **display** canonical names
without persisting anything — which is also how the stage gets validated with zero
DB risk during Phase 1.

---

## 10. API surface

Additive only. Existing fields keep their meaning.

- `GET /api/search` / `scroll` — items gain `description`, `imageUrl`, `url`,
  `canonicalName`, `aliases` (`name` is already there).
  `identityKeys` is **internal** and projected out of client responses.
  Gains `?wait=<ms>` and `?depth=shallow|full`; returns `partial` + `hasMore`
  in place of `total`/`totalPages` (addendum L2, L3, L6).
- `POST /api/admin/search` — `toSearchResult` gains the four core fields plus
  `canonicalName` and `status`. The portal can then render a result card from the
  columns alone, with no per-source knowledge.
- `GET /api/search/direct` — `toSourceShape` currently projects down to `itemInfo`.
  Extend it to `{ ...itemInfo, name, description, imageUrl, url }` so the
  grouped-by-source response is renderable the same way. (The core fields are
  already present in `itemInfo` for most sources; lifting them guarantees the keys
  exist and are consistently named across sources.)

**Follow-on, not in scope:** `GET /api/entities/:id`, `GET /api/entities?canonicalKey=`,
and a reprocessor service consuming `searchresultitem` where `processedAt: null`.

---

## 11. Rollout

| Phase | Contents | Risk | Rollback |
|---|---|---|---|
| **−1** | **Latency prerequisites, all independent of this migration:** subscribe-before-publish (L1), span timing (§4 of the addendum), crawl cache (L7), per-phrase cache keys (L9) | low | revert individually |
| **0** | Types, `normalize_name.ts`, `identity.ts`, core-field resolver, unit tests. No wiring. | none | delete files |
| **1** | `core_fields_stage` + `canonical_name_stage` registered in `default_pipeline.ts`, plus the validator rules as **warnings**. Transport fields only. Validate on preview / direct search. | low — stages are budget-guarded and failure-isolated by `Pipeline.run` | remove from `default_pipeline.ts` |
| **2** | `entity_schema.ts`, `entity_repository.ts`, dual-write behind `ENTITIES_DUAL_WRITE=true` (writes both `entities` and `reevitems`); reads stay on `reevitems` | medium | flip env to false |
| **3** | `searchresultitem` writes on the persist path | low — additive collection | stop writing |
| **4** | Backfill (`--dry-run` → `--commit`), then flip `DBService` + admin reads to `entities`; disable dual-write | medium | re-point reads at `reevitems` |
| **5** | Drop `reevitems` | — | restore from backup |
| **6** | *(optional)* merge canonical + type into one AI call | low | revert stage |

Manifest validator warnings (§3.4) ship in Phase 1 as **warnings only** so no
existing plugin breaks; promote the `name` rule to an error in Phase 4.

---

## 12. Risks & mitigations

**Pipeline budget.** `PIPELINE_BUDGET_MS` is 8s per page and already shared by
`extract-name` (per-item AI fallback) and `extract-type` (per-item AI call).
Canonicalization adds a third consumer.
→ *Mitigations:* deterministic-first means most items never reach AI; the AI
fallback is **one batched call**, not per-item; `budgetExhausted(ctx)` is checked
before it; §4.4's merge halves the ai_enriched call count. Worst case the stage is
skipped and items keep their raw `_name` — the runner's existing guarantee.

**Over-aggressive normalization.** Stripping a real part of a name (a band called
"Buy Nothing", a product whose name contains a hyphen).
→ *Mitigations:* the 70%-length-loss rejection; the spaced-separator-only rule;
the original always survives in `aliases`, so nothing is lost, only deprioritized.
Table-driven tests over real captured Google titles are part of Phase 0.

**False identity merges.** A shared tracking-stripped URL between genuinely
different items, or a weak-key collision.
→ *Mitigations:* the weak `canon:` key requires a category match; matched updates
touch names only, so a wrong match costs a spurious alias — recoverable — not lost
data. Log every match with both ids at `debug` for auditing during Phase 2–4.

**`searchresultitem` growth.** Raw Google/TMDB items are ~1–4 KB. At 10 results ×
10 pages × N searches this is manageable, but unbounded.
→ *Mitigations:* `rawHash` unique index kills replay duplicates; optional TTL via
`RAW_RESULTS_TTL_DAYS`; the collection is append-mostly with no hot reads.

**Two-collection write without a transaction.** Covered in §7 — raw-first ordering
makes a crash leave a recoverable `pending` record rather than an orphaned entity.

---

## 13. Tests

**Unit**

- `normalize_name.ts` — table-driven over captured real titles: Google shopping
  headlines, Wikipedia `" - Wikipedia"` suffixes, YouTube `"(Official Video)"`,
  all-caps product names, hyphenated legitimate names, the 70% rejection guard.
- `identity.ts` — URL canonicalization (tracking params, `www.`, trailing slash,
  case), key precedence, the weak-key-requires-category rule.
- `entity_repository.ts` — intra-batch folding, names-only update shape (assert
  `itemInfo`/`quality`/`review` appear in **no** update document), canonical
  promotion including the reviewer-outranks-extractor case.
- `core_fields_stage` — each rung of the resolution ladder per field, including a
  `preserveItemShape` (golly-style) item and an ai_enriched item whose fields come
  from `_extractedData`.
- `manifest_validator` — the §3.4 severity matrix: assert all three shipped
  plugins (`google`, `tmdb`, `golly`) still validate with zero **errors**, and that
  `tmdb`'s missing `url` and `golly`'s missing `description` surface as warnings.

**Integration**

- Run the same query twice against a stubbed source → entity count does not double,
  `aliases` grows, `quality` is byte-identical to the first write.
- A source returning the same product under two endpoints → one entity.
- `searchresultitem` count equals total results returned across both runs (raw
  archives every sighting even when the entity dedupes).
- Pipeline-budget test (extend `pipeline_budget.test.ts`) — with the AI stub
  sleeping past the deadline, items still persist with deterministic names.

**Migration**

- `--dry-run` over a snapshot of `reevitems` → assert the reported collapse ratio
  and that no doc with a resolvable name is dropped.
- Run `--commit` twice → second run writes zero new entities (idempotency).

---

## 14. File manifest

**New**

```
src/commons/entity/normalize_name.ts
src/commons/entity/identity.ts
src/commons/entity/entity_repository.ts
src/commons/entity/__tests__/{normalize_name,identity,entity_repository}.test.ts
src/commons/pipeline/stages/canonical_name_stage.ts
src/commons/pipeline/stages/core_fields_stage.ts
src/commons/schemas/entity_schema.ts
src/commons/schemas/search_result_item_schema.ts
scripts/migrate_entities.mjs
```

**Modified**

```
src/commons/pipeline/types.ts            → PIPELINE_FIELDS += description, imageUrl, url, canonicalKey, canonicalConfidence
src/commons/pipeline/default_pipeline.ts → register the two new stages
src/commons/utils/mongo_utils.ts         → extractEntityFields += the 3 new core fields + canonical; saveResponse → repository
src/commons/services/db_service.ts       → model 'entities'
src/commons/processors/api_processor.ts  → schema import; raw-archive write
src/commons/engine/reev_engine.ts        → consensus model lookup 'entities'
src/commons/types/engine.ts              → Entity + ReevItem alias
src/commons/plugins/manifest_validator.ts→ core-field validation rules (§3.4 matrix)
src/commons/config.ts                    → CANONICAL_AI_*, RAW_RESULTS_TTL_DAYS, ENTITIES_DUAL_WRITE
src/api/admin/items.ts                   → 'entities' collection; raw record on save
src/api/controllers/admin_controller.ts  → toSearchResult += core fields, canonicalName
src/api/controllers/direct_search_controller.ts → toSourceShape += core fields
plugins/golly/plugin.yaml                → add a `description` mapping
plugins/tmdb/plugin.yaml                 → add a `url` mapping
ARCHITECTURE.md, CODEBASE.md, PLUGINS.md → collection rename + the core-field contract
```

---

## 15. Open questions

1. **Entity merge.** Once `identityKeys` accumulates, two existing entities can be
   found to share a key. Deferred here. Needs its own design (which document wins,
   what happens to two `quality` blocks, two review states).
2. **Cross-search canonical stability.** `canonicalKey` is computed per sighting.
   Two spellings of the same entity from different searches produce different keys
   and stay separate until a strong key links them. Acceptable for now; a
   fuzzy-match resolver is the natural Phase 7.
3. **`INFERENCED_FALLBACK_CATEGORY = 'google'`.** An unclassified web result is
   stored under a category named after a vendor. Worth renaming to `web_page`
   during this change while the schema is already moving — flagged, not assumed.
