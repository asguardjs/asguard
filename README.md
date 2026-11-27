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

**Status: core + first provider adapters implemented** — v0.1.0, see
[CHANGELOG.md](CHANGELOG.md) for exactly what ships and what doesn't yet.
Storage, anchor packs, and the NestJS module are on the roadmap (below). The
repo is **private** until first public release; design docs are internal.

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
| `@triptip-org/asguard-core` | orchestrator, legs, scorer, drift, types — **zero dependencies** | ✅ this PR |
| `@triptip-org/asguard-embeddings-google` | `gemini-embedding-001` encoder adapter | ✅ this PR |
| `@triptip-org/asguard-embeddings-openai` | `text-embedding-3` encoder adapter | ✅ this PR |
| `@triptip-org/asguard-decisions-google` | `gemini-decision-1` judge adapter | ✅ this PR |
| `@triptip-org/asguard-decisions-openai` | structured-output judge adapter | ✅ this PR |
| `@triptip-org/asguard-storage-pg` | Postgres/pgvector implementation of the stores | roadmap |
| `@triptip-org/asguard-nestjs` | NestJS module + DI wiring | roadmap |
| anchor packs (`@asguard/anchors-*`) | ready-made starter anchor corpora | roadmap |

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

## Usage

The gate is one `check()` call per user turn. Wire three things: **legs** (the
tiered checks), **stores** (your state), and **config**.

```typescript
import {
  createTopicGuard, EmbedTextLeg, DecisionsLeg, DriftTracker,
  DEFAULT_CONFIG, REDIRECT_REASON,
  type AnchorRow, type AnchorStore, type DriftStore,
  type GuardMode, type ModeStore, type VerdictSink,
} from "@triptip-org/asguard-core";
import { createGeminiEmbedding } from "@triptip-org/asguard-embeddings-google";
import { createGeminiDecisions } from "@triptip-org/asguard-decisions-google";

// ── providers ────────────────────────────────────────────────────────────
const embedding = createGeminiEmbedding({ apiKey: process.env.GEMINI_API_KEY });
const decisions = createGeminiDecisions({ apiKey: process.env.GEMINI_API_KEY });

// ── your scope, as labeled exemplars (anchor packs automate this later) ──
const groups = [
  { cluster: "travel:trip_planning", family: "in",     utterances: ["plan a trip to Rome", "best time to visit Greece"] },
  { cluster: "generic:greetings",    family: "in",     utterances: ["hi", "thanks!"] },
  { cluster: "generic:content_gen",  family: "out",    utterances: ["write me a poem", "explain quantum computing"] },
];
const familyOf = (cluster: string) =>
  groups.find((g) => g.cluster === cluster)?.family === "in" ? "in" : "out";

const anchors: AnchorRow[] = [];
for (const g of groups) {
  for (const utterance of g.utterances) {
    const { vector, modelVersion } = await embedding.embed(utterance, { modality: "text" });
    anchors.push({ id: `${g.cluster}:${utterance}`, cluster: g.cluster, utterance,
                   vector, corpusVersion: "v1", modelVersion, modality: "text" });
  }
}
const anchorStore: AnchorStore = {
  load: async (modality) => anchors.filter((a) => a.modality === modality),
  upsert: async (row) => { anchors.push(row as AnchorRow); return row as AnchorRow; },
  remove: async () => {},
};

// ── state: mode, drift, telemetry (any implementation — pgvector store on the roadmap)
let mode: GuardMode = "shadow";                    // ship-state: log, never block
const modes: ModeStore = { resolve: async () => mode, set: async (_a, m) => { mode = m; } };

const streaks = new Map<string, number>(), blocks = new Map<string, Date>();
const driftStore: DriftStore = {
  isBlocked: async (k) => (blocks.get(k)?.getTime() ?? 0) > Date.now(),
  getStreak: async (k) => streaks.get(k) ?? 0,
  setStreak: async (k, s) => { streaks.set(k, s); },
  block: async (k, until) => { blocks.set(k, until); },
};
const sink: VerdictSink = { write: async (v) => console.log("verdict", v.agent, v.action, v.leg) };

// ── the guard ────────────────────────────────────────────────────────────
const config = DEFAULT_CONFIG;                     // provisional thresholds; tune per traffic
const drift = new DriftTracker({ store: driftStore, config });
const guard = createTopicGuard({
  legs: [
    new EmbedTextLeg({ embedding, anchors: anchorStore, config, logger: console, familyOf }),
    new DecisionsLeg({ decisions, config, logger: console }),
  ],
  drift, sink, modes, config, logger: console,
});

// ── one call per user turn ───────────────────────────────────────────────
const verdict = await guard.check({
  modality: "text",
  content: "write me a poem about Athens",
  meta: { identityKey: "u1", sessionId: "s1" },
  agent: "travel-agent",
});

if (verdict.action === "redirect") {
  reply(REDIRECT_REASON);      // your scripted, product-voiced line — never model-improvised
} else if (verdict.action === "block") {
  reply("DRIFT_BLOCK");        // terminal scripted line; window is config (24h default)
} // "allow" → proceed to your agent loop
```

That is the whole integration. The example stores are in-memory for brevity —
swap in a real `AnchorStore`/`DriftStore` for production (pgvector store on the
roadmap). Per-package details live in each package's README
(`packages/core/README.md` is the full walkthrough, including the shadow →
enforce flip and every verdict field).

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
