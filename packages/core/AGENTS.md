# @asguardjs/asguard-core — The engine: orchestrator, cascade legs, scorer, drift, types. Zero dependencies, ports-only.

**The defining invariant: this package has zero runtime dependencies.** New
capability goes behind a port or into an adapter package — a dependency added
here is a rejected PR, not a refactor.

## Entry points

- `createTopicGuard(deps: TopicGuardDeps)` — the orchestrator; one `check()` per
  user turn returns the full verdict (documented field-by-field in this
  package's README, including shadow-mode `flagged` + `signals.originalAction`).
- Fast-path leg: `EmbedTextLeg`, `buildCentroids`, `scoreVector` — anchor
  centroids and calibrated thresholds.
- Judge leg: `DecisionsLeg` — escalation on ambiguous turns.
- `DriftTracker` — identity-keyed repeated-probing counters.
- `createMemoryStores()` — the in-memory `StoresBundle` defaults.

## Traps

- Fail-open is semantic, not incidental: a guard failure resolves to
  allow + logged, never a throw. Error-handling "hardening" that surfaces a
  guard error to the caller is a regression.
- Ports (`EmbeddingPort`, `DecisionPort`, `AnchorStore`, `ModeStore`,
  `DriftStore`, `VerdictSink`) are the only seams — adapters implement them;
  core consumes them. Don't reach from core toward an adapter.
- Thresholds (`tauPass`/`tauBlock`) are calibration output, not tunables to
  nudge; changes ride the bench (see `packages/bench`).

## Tests

`npm test -w @asguardjs/asguard-core` — pure in-memory, no pg containers
needed. The 100% line-coverage gate applies to every file you touch here.
Repo-wide rules: root [AGENTS.md](../../AGENTS.md).
