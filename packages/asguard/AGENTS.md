# @asguardjs/asguard — The front door: `createAsguard()` arms the full cascade with Google providers, in-memory stores, and shadow mode.

## Entry points

- `createAsguard(options)` — the one-call path: Gemini embedding + judge legs,
  in-memory stores, console telemetry, `mode: "shadow"` default; anchor corpora
  via `packs:` (`AsguardAnchorPack`).
- `createAsguardFromPorts(ports)` — bring your own `EmbeddingPort` /
  `DecisionPort` / stores (the compose-your-own path the core README walks).
- `createAsguardWiring(options)` — the pieces plus `PgDeps`, for consumers
  upgrading to `createPgStores()` without re-wiring.
- `composeAnchors` — pack composition, re-exported from core.

## Traps

- Defaults are contract: Google providers + in-memory stores + shadow mode is
  what a builder gets with one call. Changing a default is a breaking change —
  package README + wiki page must move with it (PR checklist item).
- The umbrella may depend on adapters; the transitive set is the install
  surface — check `package.json` before assuming a provider ships in.
- Keys are options (`apiKey`), never `process.env` reads in library code — the
  shipped `asguard-playground` bin is a CLI, and its env reads are deliberate.

## Tests

`npm test -w @asguardjs/asguard` — runs against mock/loopback providers, no API
keys, no pg containers. Repo-wide rules: root [AGENTS.md](../../AGENTS.md).
