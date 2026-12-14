# 0002. One `entities` collection, deduplicated on write by identity keys

- Status: accepted

## Context and problem statement
`reevitems` stored one document per sighting; a retitled page hashed to a new `id` and landed twice.

## Considered options
1. Keep `insertMany` and dedupe at read time.
2. Dedupe on write via multikey `identityKeys`; a match updates names only.
3. A separate offline merge job.

## Decision outcome
Option 2 (`src/commons/entity/entity_repository.ts`). Refreshes of stored data are an explicit, separate write mode
(design 0005), so a re-sighting can never overwrite a reviewed record.

### Consequences
- Good: the collection accumulates entities, not duplicates; reviewed data is protected.
- Bad: one extra indexed `find` per saved page; fuzzy matches remain unsolved (roadmap RE-021).
