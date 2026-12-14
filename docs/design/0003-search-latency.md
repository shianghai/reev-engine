Status: in-progress

# Addendum — Search Endpoint Latency

> Companion to `plan-entitiesDatabase.prompt.md`. Audits the production request
> path of `GET /api/search`, and revises the entities plan so its new work does
> not land on that path.
>
> Supersedes: §7 (raw write ordering), §4.4 (AI-call merge), §11 (rollout order).

---

## 0. The path, end to end

```
GET /api/search
  └─ sanitizeSearchQuery                                    ~0 ms
  └─ searchPublisher.publish(query)          → RabbitMQ     ~1 ms  (fire-and-forget)
  └─ waitForFirstSave(bus, searchId, 50_000)                ← DOMINANT TERM
        consumer receives msg (prefetch 4)
        engine.search → pool.runTask per endpoint
          worker thread SPAWN + module graph load           ~300–1500 ms   [L4]
          ConnectionManager.init() → mongo + redis connect  ~20–100 ms     [L4]
          getPhraseCache → Redis GET (monolithic blob)      ~1–500 ms      [L9]
          wrapper.search() → upstream HTTP                  ~200–800 ms
          parseResponse → google: 10× crawl + 20 LLM calls  ~10 000–20 000 ms [L7][L8]
          pipeline.run (name/type AI)                       ≤ 8 000 ms
          saveResponse → insertMany + updateCache (awaited) ~20–500 ms     [L10]
          post 'saved' → engine → bus → API                 ~5 ms
  └─ dbService.searchItems  regex + countDocuments + skip   ~10 ms → O(n)  [L3]
  └─ res.json()
```

Two things stand out. The wait window is **50 s**, and the endpoint returns
whatever happens to be persisted when the wait ends — so the user-visible latency
is set by the slowest source, not by what the user needed.

---

## 1. Tier 1 — request-path cliffs

### L1. Publish-before-subscribe race — *worst finding*

`search_controller.ts`:

```ts
const { searchId } = searchPublisher.publish(query);        // publish FIRST
await waitForFirstSave(eventBus, searchId, SEARCH_WAIT_MS); // subscribe AFTER
```

`SearchEventBus` documents its own semantics: *"Delivery is at-most-once
(transient, no persistence): an event published before any subscriber has bound
its queue is dropped."*

So when the consumer is **fast** — warm phrase cache, cached AI extractions, a
cheap source like TMDB — the `saved` event fires before the API's exclusive queue
is bound. The fast path is missed and the request waits the **full 50 s**, then
returns data that was ready in 400 ms.

This gets *worse* as everything else gets faster. It is also inconsistent with the
rest of the codebase: `direct_search_controller.ts` and
`admin_controller.collectLiveResults` both subscribe first and publish from an
`onReady()` callback, with a comment explaining exactly this hazard.

`admin_controller.engineSearch` has the identical bug.

Secondary defect inside `waitForFirstSave`: `bus.subscribe()` is called
**without `await`** inside the promise executor, so the timer starts before the
binding completes even once the order is fixed.

**Fix**

```ts
// Generate the id up front — publish() already accepts opts.searchId.
const searchId = randomUUID();
const unsubscribe = await eventBus.subscribe(searchId, handler); // bind FIRST
try {
    searchPublisher.publish(query, { searchId });                 // then publish
    await waitFor(...);
} finally {
    await unsubscribe();
}
```

Refactor `waitForFirstSave` to the `collectLiveResults(ctx, searchId, timeoutMs,
onReady)` shape already used elsewhere, and use it from both call sites.

**Impact:** removes a 50 s tail on the happy path. Ship this first — it is
independent of the entities work and is a few lines.

---

### L2. `SEARCH_WAIT_MS` is a tail, not a timeout

Even with L1 fixed, p99 is "as long as the slowest source takes". A production
on-the-fly endpoint should respond on a **deadline** with what it has.

**Fix — invert the contract:**

```
GET /api/search?q=…&wait=<ms>

1. normalize q → searchPhraseKey
2. read persisted entities for that key                    [indexed, 1–5 ms]
3. fresh enough (within the source's refreshIntervalHours)?
     → respond NOW, fire a background refresh, done
4. otherwise: subscribe → publish → wait min(wait, SEARCH_FIRST_BYTE_MS)
5. respond with { results, partial: true, searchId }
6. signal the consumer to stop deep pagination              [L6]
```

New config:

```ts
SEARCH_FIRST_BYTE_MS: optionalInt('SEARCH_FIRST_BYTE_MS', 2_000),  // hot path
SEARCH_WAIT_MS:       optionalInt('SEARCH_WAIT_MS', 50_000),        // keep as the hard cap
```

Clients get the rest via the existing `GET /api/search/scroll` (already keyset-
paginated) or a future SSE channel — the event bus is already per-`searchId`, so
SSE is a small addition.

**Step 3 is the real prize.** A production search endpoint should mostly be a
**cache read**, with the source fan-out as a background refresh. The `entities`
collection *is* that cache — which is a stronger argument for the entities work
than the data modelling. Today every search fans out to every source regardless
of what is already stored.

---

### L3. The DB read is unindexed for its own query shape

`db_service.searchItems`:

```js
filter = { searchPhrase: { $regex: searchPhrase, $options: 'i' } }
sort   = { 'quality.overall': -1, _id: -1 }
count  = countDocuments(filter)          // in parallel, every request
paging = skip((page-1)*pageSize).limit(pageSize)
```

Four problems, all of which only appear at volume:

1. **Unanchored, case-insensitive `$regex`** cannot use `{searchPhrase: 1}` for a
   bounded scan. No prefix bounds → full index scan at best.
2. **No compound index matching filter + sort.** Mongo must either use the
   `searchPhrase` index and sort in memory (**32 MB limit → hard query failure**,
   not slowness) or use the quality index and filter-scan the collection.
3. **`countDocuments`** is a second full pass on every request, purely to fill
   `total` / `totalPages`.
4. **`skip`** is O(skip) — deep pages degrade linearly.

**Fixes**

- Persist `searchPhraseKey` — normalized (lowercase, punctuation stripped,
  whitespace collapsed) via the same `normaliseKey` the entities plan already
  reuses — and match it with **exact equality**. The regex was doing substring
  matching by accident; equality on a normalized key is the actual intent.
- Add `{ searchPhraseKey: 1, 'quality.overall': -1, _id: -1 }`. Serves filter,
  sort and pagination from one index with no in-memory sort.
- Drop `total`/`totalPages` from the hot response in favour of `hasMore` (which
  `scrollItems` already returns), or cache the count in Redis per phrase for
  30–60 s. An exact total on a live-updating collection is a fiction anyway.
- Route deep pagination through the existing keyset `scrollItems`; keep `skip`
  only for the first few pages.
- If genuine substring search is wanted, that is a text index or Atlas Search —
  not a regex.

---

### L4. One worker thread spawn per endpoint, per search

`api_processor.ts` takes its task with `parentPort.once('message', …)` and calls
`safeClose()` — `parentPort.close()` — in `doneListener` when the task finishes.
The worker then exits.

`worker_pool.ts` is written for the opposite: *"Workers are long-lived and keep
their port open across tasks, so **ANY** exit is abnormal — including code 0.
Replacing only on a non-zero code is what let the pool silently drain to nothing
after the first search."* It respawns up to `MAX_WORKER_RESPAWNS = 3`, then stops
replacing — after which every request waits `QUEUE_WAIT_TIMEOUT_MS` (15 s) and
fails.

So every search pays:

- a worker boot — full module graph (mongoose, axios, cheerio, the Anthropic SDK,
  the plugin registry), through the `tsx` bootstrap in dev;
- `ConnectionManager.init()` **inside the worker** — worker threads are separate
  V8 isolates, so this opens a fresh Mongoose pool *and* a fresh Redis client per
  task, two network handshakes on the critical path.

**Fix:** make `api_processor` genuinely long-lived —

- `parentPort.on('message', …)` handling successive tasks;
- post a terminal `{ type: 'done' }` message instead of `close()`;
- initialise Mongo/Redis **once per worker**, not per task, and keep them warm;
- reset only per-task state (the `stopped` flag, the `EndPointHandler`).

The pool already expects this; the port close is the mismatch.

> You have `worker_pool.test.ts`, `legacy_pool_tmp.ts` and
> `legacy_repro_tmp.test.ts` open right now, so this looks like the thing you're
> already on. Worth flagging that the pool is only half of it — the `close()` is
> in `api_processor.ts`'s `doneListener`, and the pool cannot stay warm while the
> worker keeps hanging up.

---

### L5. Throughput cap presenting as latency

`RABBITMQ_PREFETCH = 4`, and `SEARCH_SUCCESS_ACK_LIMIT = 0` (disabled) means the
consumer holds each message un-ACKed until `search:complete` — which for Google
means the whole pagination loop. **Four concurrent searches per consumer
process**, each able to hold its slot for `WORKER_TASK_TIMEOUT_MS` (45 s). The
fifth user simply waits.

**Fixes:** set `SEARCH_SUCCESS_ACK_LIMIT` to 1–2 in production (it ACKs *and*
calls `engine.stopSearch`); raise prefetch once workers stop churning (L4); scale
consumers horizontally — the design already supports it.

---

### L6. Nothing stops the workers after the response is sent

`ARCHITECTURE.md` describes the controller calling `engine.stopSearch(searchId)`
after `res.json()`. That was true when the engine ran in-process. It no longer
does — the engine lives in the consumer — and `searchHandler` has no way to reach
it.

So one user search runs the full loop: up to `totalPages` (phrase-cache default
5; Google's manifest allows `maxPages: 10`) × 10 items × (1 crawl + 2 LLM calls).
The user sees page 1. The system pays for ten.

**Fix:** an explicit stop path. Publish a `search:stop` control message the
consumer maps to `engine.stopSearch(searchId)`, sent when the API responds. Add a
`?depth=shallow|full` parameter so an interactive search fetches one page and a
background/admin crawl fetches everything. `SEARCH_SUCCESS_ACK_LIMIT` does this
today as a side effect — make it deliberate.

---

## 2. Tier 2 — per-page cost inside the worker

### L7. No crawl cache — biggest single win on the Google path

`PageCrawler.crawl(url)` refetches every page, every time. AI extraction *is*
Redis-cached, keyed `sha256(instruction | content)` — but you must re-crawl to
reproduce the content that produces the cache hit. So a repeated search
re-downloads up to 10 pages (8 s timeout, 2 MB cap each) in order to then hit the
AI cache.

**Fix:** cache crawl output in Redis keyed by canonical URL, TTL from the
plugin's `refreshIntervalHours` (Google declares 12). Reuses the existing
`getCachedJson`/`setCachedJson` helpers in `services/ai/cache.ts`.

**Impact:** a warm repeat search on the `ai_enriched` path drops from ~10–20 s to
sub-second, and egress falls with it.

---

### L8. Two LLM calls per item, under a tight token bucket

`classifyAndExtract` makes a classify call and an extract call **per item**. Ten
items in parallel = 20 calls through `TokenBucket(burst 10, refill 3/s)` ≈ **7 s
of pure rate-limit queueing** before per-call latency.

**Fixes:** batch the classify call (one call, N numbered snippets — the same
shape the entities plan §4.2 already specifies for canonicalization); raise
`AI_RATE_LIMIT_*` if the provider allows; and merge canonical + type into a
single call (see P3).

---

### L9. `PhraseCache` is one Redis key per endpoint holding every phrase

Key `phrase_cache:{endPointId}` stores `{ cachedPhrases: { [phrase]: {...} } }`,
read-modify-written on **every saved page** (`updateCache` → `getCache` → mutate
→ `saveCache`).

Two production problems:

1. **The value grows linearly with distinct search phrases.** At 100 k phrases
   that is a multi-MB `GET` + `JSON.parse` + `JSON.stringify` + `SET` *per saved
   page*.
2. **Concurrent searches on the same endpoint** read-modify-write the same key →
   lost updates → silently corrupted resume positions.

**Fix:** one key per (endpoint, phrase) — `phrase_cache:{endPointId}:{phraseKey}`
— with the existing TTL. O(1) size, no race, no serialization cost.

Small change, large payoff, independent of everything else here.

---

### L10. `updateCache` is awaited inside `saveResponse`

Same class of problem as the archive write you flagged: it sits between the
insert and the `saved` event the API is waiting on. With L9 done it is a single
small `SET`; make it fire-and-forget regardless.

### L11. Per-item `Set` rebuild in `validateExtractedData`

`new Set(Object.keys(entry.schema.paths))` is rebuilt per item, per page, for a
schema that never changes. Memoize per category. Minor, but free.

---

## 3. Tier 3 — keeping the entities work off the critical path

### P1. Raw archive write — **the one you called out**

Planned as a synchronous write inside `saveResponse`, raw-first for durability.
That ordering does put a full extra insert batch ahead of the `saved` event.

**Revised — fire-and-forget onto its own queue.** The worker publishes the raw
batch to `reev.raw.archive` (a RabbitMQ publish is a local buffer write,
sub-millisecond) and a separate archiver consumer performs the insert. Durability
comes from the broker, not from write ordering. `rawHash` unique still makes
replay idempotent, and `resolution: 'pending'` is still the reprocessor's queue.

Cheaper fallback if you'd rather not add a process: `void archiveRaw(...)` with
`.catch(log)`, unawaited, behind a bounded in-memory queue that drops on
overflow. Weaker durability. I'd take the broker.

**This supersedes §7's "raw records are written first, then entities" ordering.**

### P2. The dedupe `find` before write — keep it, bound it

One `find({ identityKeys: { $in: [...] } })` per batch is on the critical path.
Keep it: it replaces the duplicate-key-error path `insertMany(ordered: false)`
pays today. Make it cheap and predictable:

```js
entities.find({ identityKeys: { $in: keys } },
              { _id:1, identityKeys:1, canonicalName:1,
                canonicalNameConfidence:1, 'review.state':1 })
        .hint({ identityKeys: 1 })
        .lean()
```

with `keys` capped at the page size. ~1–3 ms on an indexed `$in` of ~20.

### P3. Canonicalization AI — make it an async upgrade

As written it adds a third consumer of `PIPELINE_BUDGET_MS` (8 s), which sits
inside the request's wait window. Three revisions:

1. **Merge canonical + type into one AI call, in scope — not a follow-up.**
   Plan §4.4 deferred this. Given L8, it should ship with the stage: one
   extraction returning `{ canonicalName, aliases, subcategory, confidence }`
   instead of two calls. That is a net *reduction* against today's cost, not an
   addition.

2. **Split the budget.** Add `PIPELINE_SYNC_BUDGET_MS` (default ~1 200 ms) for
   the request path. Deterministic normalization always runs — it is pure string
   work, microseconds. The AI fallback runs only inside the sync budget.

3. **Defer the rest.** Items still needing AI are persisted immediately with the
   deterministic name and `status: 'needs_review'`, and a message goes to
   `reev.entity.enrich`. A background worker runs the AI call and applies a
   **names-only update** — exactly the update shape §8.1 already defines, so no
   new write path is needed. The user's first response is fast; the entity
   improves within seconds.

Point 3 is the principle: **canonicalization is enrichment, not retrieval.** The
`Pipeline` class already makes this argument for its own budget —
*"the raw items are already complete before the first stage runs"* — and it
applies more strongly to a stage whose only output is a better display name.

### P4. Core-fields stage — leave synchronous

Pure field resolution over data already in memory, no I/O. Negligible, and it must
be synchronous: `description` / `imageUrl` / `url` are what the response renders.

### P5. Phase 2 dual-write

Writing both `entities` and `reevitems` doubles insert cost on the critical path.
Route the `reevitems` copy through the same archive queue as P1, or accept it —
Phase 2 is short-lived and it is the rollback insurance.

### P6. New indexes

`{identityKeys: 1}` is multikey: each insert writes one index entry per array
element (2–5 in practice). Fine. Build with `background: true` during backfill.

---

## 4. Measurement — do this first

`SearchTaskMessage.publishedAt` already exists and is **never read**. That is the
seed for a span trace. Emit timings at each hop:

| Span | From → To |
|---|---|
| `queue_wait` | `publishedAt` → consumer receives |
| `worker_start` | consumer dispatch → worker's first line |
| `upstream` | worker start → first upstream 200 |
| `enrich` | upstream → pipeline complete (tag crawl vs AI separately) |
| `persist` | pipeline → insert complete |
| `notify` | `saved` posted → API handler receives |
| `db_read` | `searchItems` in → out |
| `total` | request in → `res.json()` |

Log as one structured line per search at `info`. Without this, every fix below is
a guess — and L1 in particular is invisible in aggregate latency (it looks like
"the sources are slow", not "we missed the event").

---

## 5. Priority

| # | Change | Effort | Latency impact |
|---|---|---|---|
| 1 | **L1** subscribe-before-publish | ~20 lines | removes a 50 s tail on the happy path |
| 2 | **Measurement** (§4) | small | makes everything else verifiable |
| 3 | **L4** long-lived workers | medium | −0.3–1.5 s per search, stops pool drain |
| 4 | **L7** crawl cache | small | warm Google search: ~15 s → <1 s |
| 5 | **L9** phrase cache per-phrase keys | small | removes an O(phrases) blob per page + a write race |
| 6 | **L3** query shape + compound index | medium | prevents O(n) reads and the 32 MB sort failure |
| 7 | **L2** deadline contract + cache-first read | medium | bounded p99; needs the entities work |
| 8 | **L5/L6** stop-on-response, ACK limit | small | frees consumer slots under load |
| 9 | **L8/P3** one batched AI call | medium | −50% AI calls on the Google path |
| 10 | **P1** archive queue | medium | keeps the new write off the path |
| 11 | **L10/L11** | trivial | marginal |

**1, 2, 4 and 5 are independent of the entities migration** and can ship this
week. 7 depends on `entities` existing, which is the ordering argument for doing
the migration at all.

---

## 6. Changes to the main plan

| Section | Change |
|---|---|
| §7 write ordering | Raw archive moves to a fire-and-forget queue; drop "raw-first, then entities" |
| §4.4 AI merge | Promoted from optional follow-up to **in scope** |
| §4.2 AI fallback | Gated by a new `PIPELINE_SYNC_BUDGET_MS`; overflow deferred to `reev.entity.enrich` |
| §6.2 fields | Add `searchPhraseKey`; add index `{searchPhraseKey:1,'quality.overall':-1,_id:-1}` |
| §11 rollout | New **Phase −1**: L1, measurement, L7, L9 — all pre-migration |
| §10 API | `GET /api/search` gains `wait`, `depth`; returns `partial` + `hasMore` instead of `total` |

*(§3 of the main plan was since reworked: the `bio` subdocument was dropped in
favour of promoting `name`, `description`, `imageUrl`, `url` to entity columns
enforced by the plugin validator. Nothing in this addendum depends on that
difference — the resolution work is in-memory either way.)*
