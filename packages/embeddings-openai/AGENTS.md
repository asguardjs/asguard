# @asguardjs/asguard-embeddings-openai — Encoder leg over `text-embedding-3-small`.

Implements the core's `EmbeddingPort` — nothing else lives here. The model
default (`text-embedding-3-small`) is pinned in `src/openai-embedding.ts`; a model
swap is a calibration event, not a version bump.

## Traps

- **Fast-path latency is a product contract, not a nice-to-have.** The bench
  bar requires embed-leg p50 ≤ 1/5 of `@openai/guardrails`' — changes here are
  measured, not assumed (methodology in `packages/bench`).
- **Embedding spaces don't mix.** Anchors calibrated against one encoder's
  vectors are meaningless under another's; the anchor store and this adapter
  must agree on the encoder. Switching encoders means re-embedding the corpus.
- Provider failures surface through the core's fail-open semantics — the
  adapter reports the error, it never decides allow/deny itself.
- `AsguardAdapterError` is the typed error surface; API keys arrive via
  options, never `process.env`.

## Tests

`npm test -w @asguardjs/asguard-embeddings-openai` — mocked provider, no API
key needed; CI never calls providers. The 100% line-coverage gate applies.
Repo-wide rules: root [AGENTS.md](../../AGENTS.md).
