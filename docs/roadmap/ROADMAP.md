# Roadmap

Single source of truth for what is built, being built, and planned. Capability-based —
**no dates or timelines** (the gate rejects them). Each row has a stable `RE-###` ID and
links to the design doc that explains it.

**Status** is one of `proposed | accepted | in-progress | done | deferred`.
A design doc's `Status:` header must agree with its rows (checked by `npm run check:roadmap`).

## Workflow

1. **Design doc**: for anything non-trivial, copy [`0000-template.md`](../design/0000-template.md) to
   `docs/design/NNNN-title.md`. Keep its `Status:` header in sync with its rows here.
2. **Roadmap row**: add or update a row below (`RE-###`, status, design link).
3. **Code**: branch from `main` (`feat/...`, `fix/...`, `docs/...`); small commits with scoped subjects (`feat: ...`).
4. **Changelog**: add a line under `Unreleased` in [CHANGELOG.md](../../CHANGELOG.md).
5. **Decisions**: architectural choices that are hard to reverse get an ADR in [`docs/adr/`](../adr).
6. **Before merging**: `npm run check:roadmap && npm run lint && npm run typecheck && npm test`.

The roadmap gate (`npm run check:roadmap`, also run by `prebuild` and CI) fails when `src/**`, `plugins/**`,
`scripts/**` or `package.json` changed but nothing under `docs/roadmap/` or `docs/design/` did. There is no bypass.
In CI it diffs against `ROADMAP_BASE=origin/<base branch>`; locally against `main`. See
[ADR 0003](../adr/0003-roadmap-gate.md).

## M0 — Foundations

| ID | Feature | Status | Design | Notes |
|----|---------|--------|--------|-------|
| RE-001 | Config-driven YAML plugins (`GenericApiWrapper`, hot reload) | done | [0001](../design/0001-config-driven-plugins.md) | |
| RE-002 | RabbitMQ split: API publishes, consumer runs the engine | done | [0001](../design/0001-config-driven-plugins.md) | [ADR 0001](../adr/0001-rabbitmq-event-bus.md) |
| RE-003 | Multi-attribute quality scoring + consensus pass | done | [0001](../design/0001-config-driven-plugins.md) | |
| RE-004 | Admin API (items, plugins, env, preview search) | done | [0001](../design/0001-config-driven-plugins.md) | |
| RE-005 | Search cancellation (`stop` control message) | done | [0003](../design/0003-search-latency.md) | |

## M1 — Search correctness & latency

| ID | Feature | Status | Design | Notes |
|----|---------|--------|--------|-------|
| RE-006 | Subscribe-before-publish, deadline responses (L1, L2) | done | [0003](../design/0003-search-latency.md) | |
| RE-007 | Indexed read path via `searchPhraseKey` (L3) | done | [0003](../design/0003-search-latency.md) | |
| RE-008 | Crawl cache, batched classify, per-phrase cache keys (L7–L11) | in-progress | [0003](../design/0003-search-latency.md) | per-phrase cache keys still `proposed` as RE-020 |
| RE-009 | Span recorder for request timing | in-progress | [0003](../design/0003-search-latency.md) | |
| RE-012 | Completeness-gated search publishing | in-progress | [0004](../design/0004-completeness-gated-search.md) | |

## M2 — Entities database

| ID | Feature | Status | Design | Notes |
|----|---------|--------|--------|-------|
| RE-010 | Core entity fields + canonical-name stage (parts A, B) | in-progress | [0002](../design/0002-entities-database.md) | |
| RE-011 | Identity keys + dedupe on write (parts C, F) | in-progress | [0002](../design/0002-entities-database.md) | |
| RE-014 | `reevitems` → `entities` migration (part D) | in-progress | [0002](../design/0002-entities-database.md) | `scripts/migrate_entities.ts` |
| RE-015 | Raw search archive (part E) | in-progress | [0002](../design/0002-entities-database.md) | |

## M3 — Freshness

| ID | Feature | Status | Design | Notes |
|----|---------|--------|--------|-------|
| RE-013 | Background entity refresher (detail → recrawl → re-search) | in-progress | [0005](../design/0005-entity-refresher.md) | |
| RE-016 | Plugin `detail` endpoint block | in-progress | [0005](../design/0005-entity-refresher.md) | TMDB first |

## M4 — Entity API & merging

| ID | Feature | Status | Design | Notes |
|----|---------|--------|--------|-------|
| RE-017 | Entity merge service | proposed | [0002](../design/0002-entities-database.md) | |
| RE-018 | `GET /api/entities` | proposed | [0002](../design/0002-entities-database.md) | |
| RE-019 | Reprocessor for `searchresultitems` | proposed | [0002](../design/0002-entities-database.md) | |
| RE-021 | Fuzzy identity matching | proposed | [0002](../design/0002-entities-database.md) | |

## M5 — Operability

| ID | Feature | Status | Design | Notes |
|----|---------|--------|--------|-------|
| RE-020 | Per-phrase phrase cache; keep-alive workers (L4) | proposed | [0003](../design/0003-search-latency.md) | |
| RE-022 | Internal docs set (roadmap, design docs, ADRs, runbook) + roadmap gate | done | [ADR 0003](../adr/0003-roadmap-gate.md) | |
