# Reev Engine

Node/TypeScript search aggregation engine: API, consumer and refresher processes over MongoDB, Redis and RabbitMQ.
Start with [README.md](README.md), [ARCHITECTURE.md](ARCHITECTURE.md) and [CODEBASE.md](CODEBASE.md).

## Always update the implementation docs after every change

Every change to behaviour, structure or configuration must update the docs that describe it, in the same change. Do this
before reporting the work as done; do not leave it for a follow-up.

| If you change... | Update |
|------------------|--------|
| Processes, data flows, concurrency, data model | `ARCHITECTURE.md` |
| Directory layout, types, npm scripts, extension points | `CODEBASE.md` |
| Plugin manifest fields or validation | `PLUGINS.md` |
| Env vars (`src/commons/config.ts`) | `.env.example` and `docs/operations/runbook.md` |
| Queues, exchanges, Redis keys, Mongo indexes, ops scripts | `docs/operations/runbook.md` |
| An API endpoint or response shape | `README.md` and `ARCHITECTURE.md` |
| A design or an architectural decision | the matching `docs/design/NNNN-*.md` or a new `docs/adr/` record |
| Anything user-visible | `CHANGELOG.md` (Unreleased) |
| Status of a roadmap item | its row in `docs/roadmap/ROADMAP.md` and the `Status:` header of its design doc (keep them in sync) |

Rules:

- Edit the existing section rather than appending a note. Remove text that is no longer true.
- A code-only change fails the roadmap gate (`npm run check:roadmap`, also run by `prebuild`). Do not bypass it;
  see the workflow in [docs/roadmap/ROADMAP.md](docs/roadmap/ROADMAP.md#workflow).
- If nothing in the table applies, say so explicitly in the final message instead of silently skipping docs.
- Before finishing, run `npm run check:roadmap`, `npm run typecheck`, `npm run lint` and `npm test`.

## Conventions

- Never commit `.env` or `plugins/**/.credentials`.
- Commit only when asked.
