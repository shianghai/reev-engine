Status: in-progress

# 0004 — Completeness-gated search publishing

Roadmap: RE-012

## Summary
`GET /api/search` publishes to the search consumer based on whether the **requested page is
complete**, not on how old the stored data is. A full page is served straight from Mongo
without publishing. A short page publishes, waits until the page fills (or the search ends),
then re-reads and returns the merged page.

## Motivation
The previous rule used age (`isFresh`, `SEARCH_FRESH_MAX_AGE_HOURS`): full pages were re-published
when stale, and partial pages that happened to be fresh were never topped up. Keeping stored data
current is a separate concern, owned by the entity refresher ([0005](0005-entity-refresher.md)).

## Goals / Non-goals
- Goals: never publish for a full page; always try to fill a short one; never publish forever for a
  phrase whose sources are exhausted.
- Non-goals: `/search/direct` (never reads the DB); staleness handling (refresher).

## Design
- **Rule:** read the page first. `items.length >= pageSize` → respond, `published:false`.
- **Exhaustion marker:** when a wait ends with outcome `complete`, set Redis
  `search:exhausted:<searchPhraseKey>` for `SEARCH_EXHAUSTED_TTL_SECONDS` (default 6 h). A short page
  whose phrase is exhausted is returned as-is: `partial:false`, `exhausted:true`, no publish.
- **`waitForPage`** generalises `waitForFirstSave`: on each `saved` event the page is re-read
  (debounced ~150 ms) and the wait resolves `filled` when complete. `complete`, all-errored,
  `timeout` and `error` outcomes are unchanged. Subscribe-before-publish ordering is kept (L1).
- **Depth:** the task is published with `depth:'full'` and `targetCount = page * pageSize`. The engine
  stops dispatching further pages once the saved count for the search reaches `targetCount`
  (existing `stopSearch` path). The count is of items saved *in this search*; items already stored are
  not subtracted, so the engine may over-fetch slightly — never under-fetch.
- **Response:** the re-read page (DB order `quality.overall, _id`) plus `published` and `exhausted`.
  `partial = !complete && !exhausted`.

## Alternatives considered
- Keep age-based gating and add top-up: two overlapping rules, and a stampede risk on hot phrases.
- Count existing rows and pass `targetCount - existing`: an extra query on the hot path for a small saving.

## Test plan
Integration tests in `src/api/__tests__/search.integration.test.ts`: full page → no publish; short page →
publish and filled page; short page + exhausted marker → no publish; timeout → `partial:true`.

## Rollout
Drop `SEARCH_FRESH_MAX_AGE_HOURS`; add `SEARCH_EXHAUSTED_TTL_SECONDS`. No migration.
