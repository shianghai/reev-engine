# Changelog

All notable changes are documented here. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added
- Completeness-gated `/api/search`: publishes only when the requested page is short; `published` and `exhausted` response fields.
- Search exhaustion marker (`search:exhausted:<key>`, `SEARCH_EXHAUSTED_TTL_SECONDS`).
- `targetCount` on search tasks so the engine stops fetching once the page can be filled.
- Background entity refresher process (`dev:refresher` / `start:refresher`): a periodic job that refreshes entities
  past their source's refresh interval. It is independent of the API and consumes no queue
  (`REFRESHER_TICK_MS`, `REFRESHER_BATCH`, `REFRESHER_CONCURRENCY`).
- Plugin endpoint `detail` block and `GenericApiWrapper.fetchDetail` (TMDB configured).
- `persistBatch` refresh mode; entity fields `lastCheckedAt`, `nextRefreshAt`, `refreshFailures`.
- Docs set: roadmap (with the dev workflow), design docs, ADRs, runbook, CI.
- Roadmap gate (`check:roadmap`, wired into `prebuild`).

### Changed
- `SEARCH_FRESH_MAX_AGE_HOURS` removed; staleness is now the refresher's job.
- Root `plan-*.prompt.md` files moved to `docs/design/`.

### Fixed
- `/search/direct` no longer continues after sending a 400 for a missing query.
