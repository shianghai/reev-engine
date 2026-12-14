# 0001. RabbitMQ for search tasks and events

- Status: accepted

## Context and problem statement
The engine runs plugin worker threads and long LLM/crawl work. Running it inside the API process made request latency
and API availability depend on source speed.

## Considered options
1. Engine in the API process (original).
2. RabbitMQ: API publishes tasks to a queue; the consumer runs the engine and publishes progress to a fanout exchange.
3. Redis pub/sub only.

## Decision outcome
Option 2. Tasks use a durable queue (`RABBITMQ_SEARCH_QUEUE`); progress events use `reev.search.events`.

### Consequences
- Good: API and engine scale and fail independently; delivery counts reflect completion.
- Bad: the event bus is at-most-once, so subscribers must bind **before** publishing (the L1 fix in design 0003).
  The consumer purges its queue on startup, so anything that must survive restarts needs its own queue.
