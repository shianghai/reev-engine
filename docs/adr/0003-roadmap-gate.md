# 0003. Roadmap gate in `prebuild` and CI

- Status: accepted

## Context and problem statement
Plans lived as loose `plan-*.prompt.md` files that drifted from the code. We want planning docs kept current
without relying on reviewers to remember.

## Considered options
1. Convention only (PR template).
2. A script that fails the build when code changed without a planning-doc change, modelled on Changesets.
3. Option 2 with a bypass env var.

## Decision outcome
Option 2, no bypass. `scripts/check_roadmap.ts` runs in `prebuild` and CI. It diffs against the merge base with
`ROADMAP_BASE` (default `main`), working tree and untracked files included, and fails if `src/**`, `plugins/**`,
`scripts/**` or `package.json` changed with nothing under `docs/roadmap/` or `docs/design/`. It always lints the roadmap
(unique `RE-###` IDs, valid statuses, resolving links, design `Status:` agreement, no date-like timelines).
Outside a git work tree (Docker build contexts) it warns and skips the changed-files check.

### Consequences
- Good: a code change cannot ship without touching a roadmap row or design doc.
- Bad: trivial changes still need a one-line roadmap/design touch; there is deliberately no escape hatch.
