# @asguardjs/asguard-embeddings-google — Encoder leg over `gemini-embedding-001`.

Implements the core's `EmbeddingPort` — nothing else lives here. The model
default (`gemini-embedding-001`) is pinned in `src/gemini-embedding.ts`; a model
swap is a calibration event, not a version bump.

## Traps

- **Fast-path latency is a product contract, not a nice-to-have.** The bench
  bar requires embed-leg p50 ≤ 1/5 of `@openai/guardrails`' — changes here are
  measured, not assumed (methodology in `packages/bench`).
- Batching and caching behavior belong to the adapter; core's `TtlCache`
  wraps results, so cache-key changes affect every consumer. Don't add a
  second cache layer here.
- Provider failures surface through the core's fail-open semantics — the
  adapter reports the error, it never decides allow/deny itself.
- `AsguardAdapterError` is the typed error surface; API keys arrive via
  options, never `process.env`.

## Tests

`npm test -w @asguardjs/asguard-embeddings-google` — mocked provider, no API
key needed; CI never calls providers. The 100% line-coverage gate applies.
Repo-wide rules: root [AGENTS.md](../../AGENTS.md).
