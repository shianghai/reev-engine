# Runbook

## Processes

| Process | Dev | Prod | Scale |
|---------|-----|------|-------|
| API | `npm run dev:api` | `npm run start:api` | Stateless; run many. |
| Consumer | `npm run dev:consumer` | `npm run start:consumer` | Throughput is bounded by worker-pool size per plugin, not by consumer count (`RABBITMQ_PREFETCH`). Purges `reev.search.requests` on start. |
| Refresher | `npm run dev:refresher` | `npm run start:refresher` | Periodic job; the API does not call it. Safe to run several: one wins `refresher:leader` per tick and does that tick's work. |

Start order: MongoDB, Redis, RabbitMQ, then the processes in any order. Stop with SIGINT/SIGTERM (each drains and closes cleanly).

## Environment variables (search and refresh)

See `.env.example` for the full list.

| Variable | Default | Meaning |
|----------|---------|---------|
| `SEARCH_WAIT_MS` | 50000 | Hard cap a cold search waits. |
| `SEARCH_FIRST_BYTE_MS` | 2000 | Deadline for a search that already has some items stored. Overridable with `?wait=`. |
| `SEARCH_EXHAUSTED_TTL_SECONDS` | 21600 | How long a phrase stays marked exhausted. `0` disables the marker. |
| `RABBITMQ_SEARCH_QUEUE` | `reev.search.requests` | API to consumer. |
| `REFRESHER_TICK_MS` | 60000 | Scheduling interval. |
| `REFRESHER_BATCH` | 100 | Max entities refreshed per tick (across all plugins). |
| `REFRESHER_CONCURRENCY` | 4 | Entities refreshed concurrently within a tick. |
| `REFRESHER_DEFAULT_INTERVAL_HOURS` | 24 | Used when a plugin declares no `trustScore.refreshIntervalHours`. |

`SEARCH_FRESH_MAX_AGE_HOURS` was removed: staleness is the refresher's concern.

## Queues and exchanges

| Name | Type | Notes |
|------|------|-------|
| `reev.search.requests` | durable queue | Search tasks and `stop` controls. Purged by the consumer on startup. |
| `reev.search.events` | exchange | `started`, `saved`, `error`, `complete` (with `errorCount`, `truncated`). At-most-once: subscribe before publishing. |

## Redis keys

| Key | Set by | Meaning |
|-----|--------|---------|
| `search:exhausted:<searchPhraseKey>` | API | A search for this phrase ran cleanly to the end and still could not fill a page. TTL `SEARCH_EXHAUSTED_TTL_SECONDS`. Delete it to force a re-search. |
| `refresher:leader` | Refresher | Per-tick leader lock (`SET NX PX`). |
| `refresher:phrase:<plugin>:<key>` | Refresher | Dedupes phrase re-searches within a tick. |
| phrase cache / `crawl:page:*` | Workers | Per-endpoint pagination cursor and crawled page cache. |

## Refresher behaviour

- Stale = `fetchedAt` older than the plugin's `refreshIntervalHours` and `nextRefreshAt` unset or past.
- Selected entities are claimed (`nextRefreshAt` = now + 15 min) so an overlapping tick or another instance skips them.
- `approved` / `edited` entities are never overwritten; they get `lastCheckedAt` and are parked for one interval.
- Failure: `refreshFailures++`, `nextRefreshAt = now + min(7 d, 5 min * 2^(n-1))`. HTTP 404/410 from a detail endpoint sets `status: unknown`.
- Each tick logs `scanned` plus the outcome counts (`refreshed`, `checked`, `gone`, `requested`, `failed`).
- Force one entity: `db.entities.updateOne({_id}, {$unset: {nextRefreshAt: 1}, $set: {fetchedAt: new Date(0)}})`; the next tick refreshes it.
- Retry a backed-off entity now: `db.entities.updateOne({_id}, {$unset: {nextRefreshAt: 1}, $set: {refreshFailures: 0}})`.

## Indexes

Built by Mongoose on startup. New with the refresher: `{ sourceName: 1, fetchedAt: 1 }`. On a large collection, create it
ahead of deploy: `db.entities.createIndex({ sourceName: 1, fetchedAt: 1 }, { background: true })`.

## Scripts

| Script | Purpose |
|--------|---------|
| `npx tsx scripts/migrate_entities.ts [--commit] [--limit=N] [--since=YYYY-MM-DD]` | Backfill `reevitems` into `entities`. Dry run unless `--commit`. |
| `npx tsx scripts/backfill_quality.ts` | Recompute quality scores for documents scored by an older formula. |
| `npm run check:roadmap` | Roadmap gate and docs lint. |

## Secrets and access

- `.env` holds API keys (`AI_API_KEY`, `TMDB_API_KEY`, ...) and is git-ignored; `.env.example` carries placeholders only.
- Plugin credentials live in `plugins/**/.credentials`, also git-ignored.
- The admin API (`/api/admin/*`) can edit plugins and the environment: keep it off the public network.
- Rotate any key that has appeared in a commit, log or ticket.

## Troubleshooting

- **Search always publishes for the same phrase**: it has fewer results than `pageSize` and the exhaustion marker is not being set
  (a source errored, or the search was cut short, so it is deliberately not marked). Check the consumer logs.
- **Refresher logs `scanned: 0` forever**: no entity is past its interval, or the `sourceName` on stored entities does not match a
  plugin `displayName`.
- **Same entity fails every interval**: look at `refreshFailures` and the `EntityRefresher: refresh failed` log reason (plugin removed,
  endpoint renamed, id not resolvable from `detail.idFrom`).
