# asguard

> Your agent, guarded.

**Purpose-scoping guardrails for LLM agents.** asguard decides whether a user
request is within your agent's product mission — travel planner, insurance
bot, HR assistant — and deflects everything else with a deterministic,
product-voiced reply, before the request ever reaches your LLM.

Status: **design complete, pre-implementation.** The full design lives in
[docs/design.md](docs/design.md). This repository is **private** until first
public release.

## What it is

A tiered, fail-open gate that runs once per user turn:

```
message ─▶ embedding fast-path (anchor centroids, calibrated thresholds)
        ─▶ ambiguous ~15% ─▶ decision model (calibrated yes/no, e.g.
                             gemini-decision-1) ─▶ allow / redirect
        ─▶ drift tracker (consecutive deflects → block)
```

- **Anchor fast path** — a versioned corpus of labeled exemplars in pgvector;
  nearest-centroid scoring with quantile-calibrated thresholds; explicit
  abstention (the classifier may say "I don't know").
- **Decision leg** — calibrated yes/no questions over the message + recent
  turns. Pluggable: Gemini Decisions, any chat model as judge, local ONNX
  classifiers.
- **Drift tracking** — identity-keyed, server-owned; repeated probing is an
  abuse signal, not a per-message event.
- **Shadow-first rollout** — every verdict is logged; enforcement is an
  explicit operator action, never a deploy artifact.

## Packages

| Package | Contents |
|---|---|
| `@asguard/core` | orchestrator, legs, scorer, drift, types — **zero dependencies** |
| `@asguard/embeddings-google` · `embeddings-onnx` · `embeddings-openai` | encoder adapters |
| `@asguard/decisions-google` · `decisions-llm` · `decisions-onnx` | decision-model adapters |
| `@asguard/storage-pg` | reference Postgres/pgvector implementation of the stores |
| `@asguard/nestjs` | NestJS module, DI wiring, internal admin endpoints |

**Injectability contract:** the core ships with zero vendor imports. Every
capability is an injected port — `EmbeddingPort`, `DecisionPort`,
`AnchorStore`, `ModeStore`, `DriftStore`, `VerdictSink`. Bring your own
everything.

## Relationship to Triptip

asguard is extracted from the guardrails designed for
[Triptip](https://github.com/triptip-org/triptip)'s travel-planning agent
(Abigail). Triptip's `libs/topic-guard` is the first consumer and reference
application; its production traffic is the calibration and evaluation ground
truth.

## Installation & publishing

**Private phase (now):** packages publish to **GitHub Packages** under the org
scope — same pattern as `@triptip-org/common`:

- Package names: `@triptip-org/asguard-core`, `@triptip-org/asguard-nestjs`, …
  (GitHub Packages requires the npm scope to match the repo owner).
- Registry: `https://npm.pkg.github.com` via `publishConfig`; auth via a PAT
  with `read:packages` in the consumer's environment (never committed):

```ini
# .npmrc (consumer)
@triptip-org:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_PACKAGES_TOKEN}
```

See [.npmrc.example](.npmrc.example).

**Public release (later):** packages move to npmjs.com under the decided
`@asguard/*` scope — `@asguard/core`, `@asguard/nestjs`, … The rename touches
exactly one consumer (Triptip), so it is a coordinated one-line dependency
change. Package identity (`asguard`) and scope (`@triptip-org` vs `@asguard`)
are deliberately decoupled.

## License

MIT — see [LICENSE](LICENSE).
