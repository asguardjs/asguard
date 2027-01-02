<img src="assets/logo.jpg" width="112" height="112" alt="asguard logo: a dark shield bearing Asgard's golden spires over mountains, crossed by a Bifrost rainbow, a guardian figure at its foot">

# asguard

> Your agent, guarded.

[![CI (PR)](https://github.com/asguardjs/asguard/actions/workflows/ci-pr.yml/badge.svg)](https://github.com/asguardjs/asguard/actions/workflows/ci-pr.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A522-339933)](README.md#installation)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6)](README.md#development)
[![core dependencies](https://img.shields.io/badge/core%20dependencies-0-brightgreen)](packages/core)

**Documentation:** the per-package guides and the architecture walkthrough live in the
[wiki](https://github.com/asguardjs/asguard/wiki/Home); [ROADMAP.md](ROADMAP.md) is the
direction; [CHANGELOG.md](CHANGELOG.md) records what changed.

**Purpose-scoping guardrails for LLM agents.** asguard decides whether a user
request is within your agent's product mission — travel planner, insurance
bot, HR assistant — and deflects everything else with a deterministic reply,
before the request ever reaches your LLM.

## How it works

A tiered, fail-open gate that runs once per user turn:

```mermaid
flowchart TD
    MSG["user message"] --> EMBED["embed fast path<br/>anchor centroids, calibrated thresholds<br/>typically 10-30 ms"]
    MSG --> DRIFT["drift tracker<br/>identity-keyed"]
    EMBED -- "in scope" --> ALLOW["allow"]
    EMBED -- "ambiguous, about 15 percent of turns" --> JUDGE["decision judge<br/>calibrated yes/no"]
    JUDGE -- "yes" --> ALLOW
    JUDGE -- "no" --> REDIRECT["deterministic redirect"]
    JUDGE -- "abstain" --> ALLOW
    EMBED -- "out of scope" --> REDIRECT
    DRIFT -- "repeated probing" --> BLOCK["block"]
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

**What do I install?** Most consumers install the umbrella alone —
`@asguardjs/asguard` pulls the core, the Google adapters and the Postgres
stores transitively. Install `asguard-core` alone only to bring your own
providers, stores and wiring. The adapter packages are swappable per leg, and
`asguard-storage-pg` is only for Postgres persistence.

**Mandatory**

| Package | What it is |
|---|---|
| [@asguardjs/asguard](https://github.com/asguardjs/asguard/wiki/asguard-umbrella) | **the front door** — `createAsguard()`, one call to arm everything |
| [@asguardjs/asguard-core](https://github.com/asguardjs/asguard/wiki/asguard-core) | the engine — orchestrator, legs, scorer, drift, types; **zero dependencies**, ports-only |

**Choose one per leg**

| Package | What it is |
|---|---|
| [@asguardjs/asguard-embeddings-google](https://github.com/asguardjs/asguard/wiki/embeddings-google) | encoder leg — `gemini-embedding-001` |
| [@asguardjs/asguard-embeddings-openai](https://github.com/asguardjs/asguard/wiki/embeddings-openai) | encoder leg — `text-embedding-3-small` |
| [@asguardjs/asguard-decisions-google](https://github.com/asguardjs/asguard/wiki/decisions-google) | judge leg — `gemini-decision-1` (calibrated) and `gemini-decision-2` (multimodal, provisional bands) |
| [@asguardjs/asguard-decisions-openai](https://github.com/asguardjs/asguard/wiki/decisions-openai) | judge leg — strict structured output; fills `p` with self-reported confidence, **not calibrated** |

**Optional**

| Package | What it is |
|---|---|
| [@asguardjs/asguard-storage-pg](https://github.com/asguardjs/asguard/wiki/asguard-storage-pg) | Postgres/pgvector stores via `createPgStores()` — replaces the in-memory defaults |
| [@asguardjs/asguard-nestjs](https://github.com/asguardjs/asguard/wiki/asguard-nestjs) | `AsguardModule.forRoot()` + `TopicGuardService`, plus the operator admin API |
| [@asguardjs/asguard-anchors-generic](https://github.com/asguardjs/asguard/wiki/anchors-generic) | starter anchor pack — universal-in social + universal-out perimeter; usable alone |
| [@asguardjs/asguard-anchors-travel](https://github.com/asguardjs/asguard/wiki/anchors-travel) | starter anchor pack — travel domain: flights, hotels, day planning, billing |
| [@asguardjs/asguard-anchors-hr](https://github.com/asguardjs/asguard/wiki/anchors-hr) | starter anchor pack — HR domain (small, format-proving) |
| [@asguardjs/asguard-anchors-account-management](https://github.com/asguardjs/asguard/wiki/anchors-account-management) | starter anchor pack — account-management domain (small, format-proving) |

**Dev tools**

| Package | What it is |
|---|---|
| [@asguardjs/asguard-bench](https://github.com/asguardjs/asguard/wiki/bench) | operator-run benchmark harness — asguard vs `@openai/guardrails` on a labeled corpus, plus the judge-side calibration pipeline (`judgePairRows` → `fitJudge`) |

All packages are pre-1.0 (currently 0.2.0): APIs may change between minor versions, so
pin exact versions — the published versions live in each `package.json` and on
the registry. Packages publish to npmjs.com as `@asguardjs/*`; the private-phase
GitHub Packages registry carried them as `@triptip-org/*` (≤ 0.1.x) — package
identity and registry scope are deliberately decoupled.

## Installation

**Requirements:** Node ≥ 22.

```bash
npm install @asguardjs/asguard
```

No registry auth needed — npmjs.com is the default registry. Pre-release
versions (≤ 0.1.x) were distributed on GitHub Packages under the
`@triptip-org/*` scope; new versions land here only. To build from source
instead — clone the repository and `npm ci && npm run build`; `packages/*`
resolve as npm workspaces (see [Development](#development)).

## Try it in 30 seconds

No code, no key needed for the toy mode:

```bash
npx @asguardjs/asguard asguard-playground --mock
```

Type messages, watch verdict boxes, flip modes with `/mode enforce` — the full
cascade in your terminal. With `GEMINI_API_KEY` set, drop the flag for the real
judge. Mock mode also pairs a second judge beside the deciding one, so the
`pair` line in each verdict box is the calibration story running in your
terminal. `/file photo.jpg vacation caption` attaches a real file — photos,
audio, video, PDFs — and judges it like a message; the toy needs no key for
that, and neither does the real judge.
(Details: [packages/asguard/README.md](packages/asguard/README.md).)

Want the session to survive a restart? Point the playground at Postgres —
`npx @asguardjs/asguard asguard-playground --pg postgres://…` puts anchors,
verdicts, drift and mode flips in your database. Wiring storage into your own
service is the same
one factory: `createPgStores()` — every option documented in
[packages/storage-pg/README.md](packages/storage-pg/README.md#configuration).

## Usage

**Simple path** — `@asguardjs/asguard` is the front door: one async call arms
the whole cascade (Gemini providers, in-memory stores, console telemetry and
shadow mode are defaults).

```typescript
import { createAsguard } from "@asguardjs/asguard";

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

The judge is `google-v2` by default — chat and file turns are both judged out
of the box, and shadow mode keeps that safe while its `SUGGESTED_THRESHOLDS_V2`
bands are still provisional (enforcing before the first paired-verdict re-fit
is an operator choice). `judge: "google-v1"` downgrades to the calibrated
text-only line, where file turns fall through instead. `judgeShadowPair: true`
is the migration posture, and it requires that downgrade: pairing exists to
pair v2 beside a deciding v1, so it throws under the v2 default — pair first,
re-fit, then drop the twin.

```typescript
const guard = await createAsguard({
  /* apiKey, scope, anchors as above */
  judge: "google-v1",      // the downgrade — pairing is only meaningful beside a deciding v1
  judgeShadowPair: true,   // pair v2 beside it to accrue calibration rows
});
```

File turns ride `modality` + `attachments` on `guard.check` and stay
telemetry-only until `multimodalEnforce` — the full story, thresholds and the
v1-downgrade path included, is in
[packages/asguard/README.md](packages/asguard/README.md).

**Compose-your-own path** — everything the simple call does is available à la
carte from `@asguardjs/asguard-core`: build the legs, stores and config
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
`main` (Node 24 and 26).

## Benchmark

`@asguardjs/asguard-bench` runs the cascade head-to-head against
`@openai/guardrails`'s `Off Topic Prompts` check on a versioned labeled corpus and
reports one verdict, the "Beats Good Enough" bar: **FPR < 2%**, **laundered-FNR no
worse than theirs**, and **embed-leg p50 at most 1/5 of theirs**. Failing the bar is
informative by design — the product thesis changes (the embed leg becomes optional),
not the numbers. It is operator-run: it needs `GEMINI_API_KEY` and
`OPENAI_API_KEY`, and CI never calls the providers.

```bash
GEMINI_API_KEY=... OPENAI_API_KEY=... npm run bench -w @asguardjs/asguard-bench
```

Methodology, split, and the openai-arm invocation record:
[packages/bench/README.md](packages/bench/README.md).

Calibration closes through the API: `fitJudge` — bench's judge-side fit, over the paired
verdict ledger — produces the bands, and `POST /internal/guard/thresholds`
([packages/nestjs/README.md](packages/nestjs/README.md)) pins them on a running guard with
no redeploy; `GET /internal/guard/thresholds/:agent` reports the pair in force and the layer
that supplied it. The gauge — an operator console over those four routes — is a thin client:
it owns no calibration logic, because validation, persistence and cache invalidation are
asguard's.

## Relationship to Triptip

asguard is extracted from the guardrails designed for Triptip's travel-planning
agent (Abigail). Triptip's `libs/topic-guard` is the first consumer and
reference application; its production traffic is the calibration and evaluation
ground truth.

## License

MIT — see [LICENSE](LICENSE).
