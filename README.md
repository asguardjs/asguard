<img src="assets/logo.svg" width="112" height="112" alt="asguard logo: a dark shield carrying a guarded gate, crossed by three Bifrost arcs in gold, red and blue">

# asguard

> Your agent, guarded.

[![CI (PR)](https://github.com/triptip-org/asguard/actions/workflows/ci-pr.yml/badge.svg)](https://github.com/triptip-org/asguard/actions/workflows/ci-pr.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A522-339933)](README.md#installation)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6)](README.md#development)
[![core dependencies](https://img.shields.io/badge/core%20dependencies-0-brightgreen)](packages/core)

**Purpose-scoping guardrails for LLM agents.** asguard decides whether a user
request is within your agent's product mission — travel planner, insurance
bot, HR assistant — and deflects everything else with a deterministic reply,
before the request ever reaches your LLM.

**Status: core, provider adapters, storage, the anchor packs, the NestJS module and the
verdict-telemetry ledger implemented** — see [CHANGELOG.md](CHANGELOG.md) for exactly
what ships and what doesn't yet. The admin API — the four operator controllers behind
`GUARD_ADMIN_CONTROLLERS` plus its OpenAPI document — is the wave on this branch
([packages/nestjs/README.md](packages/nestjs/README.md#admin-api--swagger)).
The repo is **private** until first public release; design docs are internal.

## How it works

A tiered, fail-open gate that runs once per user turn:

```
message ─▶ embedding fast path (~10–30ms)
        │    anchor centroids · calibrated thresholds · explicit abstention
        ├─▶ ambiguous ~15% ─▶ decision judge (calibrated yes/no + context)
        │    allow / redirect
        └─▶ drift tracker ─▶ repeated probing → block (identity-keyed)
```

- **Fail-open everywhere** — any guard failure degrades to *allow + logged*,
  never to a broken chat. The gate is never the outage.
- **Shadow-first** — the default mode is `shadow`: every verdict is logged,
  nothing blocks. Enforcement is an explicit operator action, never a deploy
  artifact.
- **Provider-neutral** — every capability the core needs is an injected port
  (`EmbeddingPort`, `DecisionPort`, `AnchorStore`, `ModeStore`, `DriftStore`,
  `VerdictSink`). The core ships with **zero dependencies**.

## Packages

| Package | Contents | Status |
|---|---|---|
| `@triptip-org/asguard` | **the front door** — `createAsguard()`, one call to arm everything | ✅ shipped |
| `@triptip-org/asguard-core` | orchestrator, legs, scorer, drift, types — **zero dependencies** | ✅ shipped |
| `@triptip-org/asguard-embeddings-google` | `gemini-embedding-001` encoder adapter | ✅ shipped |
| `@triptip-org/asguard-embeddings-openai` | `text-embedding-3` encoder adapter | ✅ shipped |
| `@triptip-org/asguard-decisions-google` | `gemini-decision-1` judge adapter | ✅ shipped |
| `@triptip-org/asguard-decisions-openai` | structured-output judge adapter | ✅ shipped |
| `@triptip-org/asguard-storage-pg` | `createPgStores()` — Postgres/pgvector implementation of the four store ports | ✅ shipped |
| `@triptip-org/asguard-anchors-generic` | starter pack — universal-in social + universal-out perimeter; usable alone | ✅ shipped (PR #5) |
| `@triptip-org/asguard-anchors-travel` | starter pack — travel domain: flights, hotels, day planning, billing | ✅ shipped (PR #5) |
| `@triptip-org/asguard-anchors-hr` | starter pack — HR domain (small, format-proving) | ✅ shipped (PR #5) |
| `@triptip-org/asguard-anchors-account-management` | starter pack — account management (small, format-proving) | ✅ shipped (PR #5) |
| `@triptip-org/asguard-bench` | the "Beats Good Enough" benchmark harness — asguard vs `@openai/guardrails` on a labeled corpus | ✅ shipped (operator-run) |
| `@triptip-org/asguard-nestjs` | `AsguardModule.forRoot()` + `TopicGuardService` — the cascade as a NestJS dependency; the admin API's four operator controllers + OpenAPI document | ✅ shipped (PR #6) · admin API on this branch |

Status key: **✅ shipped** = merged to `main` (PRs #1–#7). Two waves are open PRs, not
merged yet: **#8** — the verdict telemetry ledger (the pg read surface, embeddings +
`embed_model` provenance, the playground's `/ledger` and `/verdicts`) — and the admin-api
branch this README sits on, which stacks on it.

Public release renames the scope to `@asguard/*` on npmjs.com; package
identity and registry scope are deliberately decoupled.

## Installation

**Requirements:** Node ≥ 22.

**Today (pre-publish):** the packages are not yet on a registry — private-phase
publishing (GitHub Packages under `@triptip-org/*`) is a later milestone.
Consume the repository directly: clone it, and `packages/*` resolve as npm
workspaces.

```bash
git clone git@github.com:triptip-org/asguard.git
cd asguard && npm ci && npm run build && npm test
```

**When published** (private phase → GitHub Packages):

```bash
npm install @triptip-org/asguard-core @triptip-org/asguard-embeddings-google @triptip-org/asguard-decisions-google
```

with registry auth in the consumer's `.npmrc` (see
[.npmrc.example](.npmrc.example)):

```ini
@triptip-org:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_PACKAGES_TOKEN}
```

## Try it in 30 seconds

No code, no key needed for the toy mode:

```bash
npx asguard-playground --mock
```

Type messages, watch verdict boxes, flip modes with `/mode enforce` — the full
cascade in your terminal. With `GEMINI_API_KEY` set, drop the flag for the real
judge. (Details: [packages/asguard/README.md](packages/asguard/README.md).)

Want the session to survive a restart? Point the playground at Postgres —
`npx asguard-playground --pg postgres://…` puts anchors, verdicts, drift and
mode flips in your database. Wiring storage into your own service is the same
one factory: `createPgStores()` — every option documented in
[packages/storage-pg/README.md](packages/storage-pg/README.md#configuration).

## Usage

**Simple path** — `@triptip-org/asguard` is the front door: one async call arms
the whole cascade (Gemini providers, in-memory stores, console telemetry and
shadow mode are defaults).

```typescript
import { createAsguard } from "@triptip-org/asguard";

const guard = await createAsguard({
  apiKey: process.env.GEMINI_API_KEY,
  mode: "shadow",                      // default: log every verdict, never block
  scope: "A travel-planning assistant. Trips, destinations, itineraries, and the user's own trip/account questions are in scope.",
  anchors: {
    "travel:trip_planning": { family: "in",  examples: ["plan a trip to Rome", "best time to visit Greece"] },
    "social:greetings":     { family: "in",  examples: ["hi", "thanks!"] },
    "generic:content_gen":  { family: "out", examples: ["write me a poem", "explain quantum computing"] },
  },
});

// once per user turn
const verdict = await guard.check({ text: "write me a poem about Athens",
                                    identityKey: "u1", sessionId: "s1", agent: "travel-agent" });
// shadow: verdict.action === "allow" but flagged === true, with
// verdict.signals.originalAction telling you what enforcement would have done.
```

Flip to `mode: "enforce"` when your calibration data says you're ready; on
`redirect`/`block`, reply with your scripted line (see core's `REDIRECT_REASON` /
`BLOCK_REASON`).

**Compose-your-own path** — everything the simple call does is available à la
carte from `@triptip-org/asguard-core`: build the legs, stores and config
yourself and call `createTopicGuard` (see
[packages/core/README.md](packages/core/README.md) for the full walkthrough,
including every verdict field and the drift/mode semantics). Durable storage is
one import away — `createPgStores()` from
[packages/storage-pg/README.md](packages/storage-pg/README.md) replaces the
in-memory defaults — and starter anchor corpora are one `packs:` array away
(see [packages/asguard/README.md](packages/asguard/README.md#anchor-packs)).

### Modes

| Mode | Behavior |
|---|---|
| `shadow` *(default)* | Every verdict logged; redirects/blocks converted to allow + flagged. Enforcement is never a deploy artifact. |
| `enforce` | Redirects and blocks execute; 3 consecutive redirects block an identity for 24h (configurable). |
| `disabled` | Gate off; verdicts still logged. |

## Development

```bash
npm ci              # install (npm workspaces)
npm run build       # tsc, all packages
npm run typecheck   # strict typecheck, src + tests
npm test            # all suites
```

CI: `ci-pr` verifies every pull request; `ci-main` verifies every push to
`main` (Node 22 and 24).

## Benchmark

`@triptip-org/asguard-bench` runs the cascade head-to-head against
`@openai/guardrails`'s `Off Topic Prompts` check on a versioned labeled corpus and
reports one verdict, the "Beats Good Enough" bar: **FPR < 2%**, **laundered-FNR no
worse than theirs**, and **embed-leg p50 at most 1/5 of theirs**. Failing the bar is
informative by design — the product thesis changes (the embed leg becomes optional),
not the numbers. It is operator-run: it needs `GEMINI_API_KEY` and
`OPENAI_API_KEY`, and CI never calls the providers.

```bash
GEMINI_API_KEY=... OPENAI_API_KEY=... npm run bench -w @triptip-org/asguard-bench
```

Methodology, split, and the openai-arm invocation record:
[packages/bench/README.md](packages/bench/README.md).

## Relationship to Triptip

asguard is extracted from the guardrails designed for Triptip's travel-planning
agent (Abigail). Triptip's `libs/topic-guard` is the first consumer and
reference application; its production traffic is the calibration and evaluation
ground truth.

## License

MIT — see [LICENSE](LICENSE).
