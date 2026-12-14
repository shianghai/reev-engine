# Reev Engine

An API integration and search aggregation engine. A search fans out across config-driven source plugins (TMDB, Google CSE
with AI enrichment, ...), normalises and scores every result, de-duplicates them into one `entities` collection, and serves
them from a quality-ranked store. A background refresher keeps stored entities fresh.

## Quickstart

Requires Node 20+, MongoDB, Redis and RabbitMQ.

```bash
# 1. Dependencies (Docker)
docker run -d --name reev-mongo  -p 27017:27017 mongo:7
docker run -d --name reev-redis  -p 6379:6379   redis:7
docker run -d --name reev-rabbit -p 5672:5672 -p 15672:15672 rabbitmq:3-management

# 2. Configuration
cp .env.example .env        # set MONGODB_URI, TMDB_API_KEY, AI_API_KEY, ...

# 3. Run API + consumer + refresher with hot reload
npm install
npm run dev

# 4. Try it
curl "http://localhost:3000/api/search?q=the+matrix&pageSize=10"
```

## Processes

```
 client --> API ----publish----> reev.search.requests --> Consumer (ReevEngine, plugins, workers)
             ^   <-- reev.search.events (saved / complete) --'          |
             |                                                          v
             +---------------------- read ------------------------- MongoDB (entities)
                                                                        ^
 Refresher (periodic, no queue) --- refresh writes ------------------'
```

- **API** (`src/api`) reads the requested page from Mongo. A full page is returned immediately; a short page publishes a search
  and waits for it to fill. [Design 0004](docs/design/0004-completeness-gated-search.md).
- **Consumer** (`src/consumer`) runs the engine: one worker pool per plugin, results persisted as de-duplicated entities.
- **Refresher** (`src/refresher`) re-fetches entities older than their source's `refreshIntervalHours`.
  [Design 0005](docs/design/0005-entity-refresher.md).

## Documentation

| Doc | What |
|-----|------|
| [ARCHITECTURE.md](ARCHITECTURE.md) | Processes, data flows, concurrency, data model |
| [CODEBASE.md](CODEBASE.md) | Directory map, types, scripts, extension points |
| [PLUGINS.md](PLUGINS.md) | Writing a source plugin (manifest reference) |
| [docs/roadmap/ROADMAP.md](docs/roadmap/ROADMAP.md) | What is built, in progress and planned; workflow and the roadmap gate |
| [docs/design/](docs/design) | Numbered design docs |
| [docs/adr/](docs/adr) | Architecture decision records |
| [docs/operations/runbook.md](docs/operations/runbook.md) | Env vars, queues, Redis keys, scripts |
| [CHANGELOG.md](CHANGELOG.md) | Release notes |

## Scripts

`npm run dev` | `build` | `test` | `lint` | `typecheck` | `check:roadmap`. See [CODEBASE.md](CODEBASE.md#scripts).
