Status: in-progress

# 0005 — Background entity refresher

Roadmap: RE-013, RE-016

## Summary
A separate background process, which runs on a timer and is never triggered by the API, re-fetches stored entities whose `fetchedAt` has aged past their plugin's
`trustScore.refreshIntervalHours`, using the cheapest strategy the source supports.

## Motivation
Nothing refreshes stored entities. `persistBatch` deliberately never overwrites
`itemInfo/quality/fetchedAt` on a match, plugins had no detail endpoints, and there is no scheduler.

## Goals / Non-goals
- Goals: keep entities within their source's declared freshness; never overwrite human-reviewed data;
  back off on failure; run safely as several instances.
- Non-goals: merging duplicate entities; changing search read paths.

## Design
- **Process:** `src/refresher/` (`index.ts`, `entity_refresher.ts`, `strategies.ts`); scripts
  `dev:refresher` / `start:refresher`. Loads plugin manifests with `PluginRegistry` (no worker pools are
  needed: refreshes run in-process).
- **Scheduler:** tick loop (`REFRESHER_TICK_MS`, 60 s) guarded by Redis lock `refresher:leader`
  (`SET NX PX`). Each tick selects up to `REFRESHER_BATCH` stale entities per plugin
  (`fetchedAt < now - refreshIntervalHours`, `nextRefreshAt` unset or past) using index
  `{sourceName:1, fetchedAt:1}`, claims them (`nextRefreshAt = now + 15 min`) and refreshes them in the same
  tick, in-process, `REFRESHER_CONCURRENCY` at a time. There is no refresh queue and no consumer: the API
  neither triggers nor talks to the refresher. Several instances are safe because the leader lock and the
  claim keep two ticks off the same entity.
- **Strategies**, first applicable wins: (1) plugin endpoint `detail` block → `GenericApiWrapper.fetchDetail`;
  (2) `ai_enriched` → recrawl `entity.url` bypassing the crawl cache; (3) phrase re-search via a normal
  `SearchTaskMessage` with `refresh:true`, deduped per phrase per tick. This is the refresher's only RabbitMQ
  use: it publishes to the search queue for the search consumer, and consumes nothing.
- **Persistence:** `persistBatch(model, docs, {mode:'refresh'})`: on match `$set` itemInfo, core fields, quality,
  trustScore, fetchedAt — except `review.state ∈ {approved, edited}`, where only `lastSeenAt/lastCheckedAt` move.
  Default mode `sighting` is unchanged.
- **Failure:** `refreshFailures++`, `nextRefreshAt = now + min(7 d, 5 min · 2^failures)`. A 404 from a detail
  endpoint sets `status:'unknown'`.
- **Forcing a refresh:** there is no endpoint. Clear the entity's `nextRefreshAt` and set an old `fetchedAt`
  (runbook), and the next tick picks it up.

## Alternatives considered
- Cron in the consumer: couples refresh load to interactive search capacity.
- A job library (BullMQ/agenda): new dependency for what a Redis lock already provides.
- A refresh queue with the scheduler publishing and an executor consuming: extra moving parts and a second
  durable queue for work that one timer-driven loop does fine. Dropped.

## Test plan
Unit: strategy selection, staleness query builder, backoff, `persistBatch` refresh mode, `detail` manifest validation.

## Rollout
New indexes build on deploy. Start the refresher after the schema change is live. Rollback: stop the process.
