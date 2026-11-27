# asguard-core Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `@triptip-org/asguard-core` — a zero-dependency TypeScript library implementing the topic-guard cascade (embedding fast-path → decision-model escalation → drift blocking) behind injectable ports.

**Architecture:** One orchestrator runs ordered `GuardLeg` implementations; first decisive verdict wins, all-abstain → allow + flag (fail-open). Every capability the core needs from the world is an injected port (`EmbeddingPort`, `DecisionPort`, `AnchorStore`, `ModeStore`, `DriftStore`, `VerdictSink`, `LoggerPort`). All state is TTL-cached or store-backed; nothing is module-global.

**Tech Stack:** TypeScript 5.x, Node >= 20, vitest, `node:crypto` for hashing. Zero runtime dependencies (spec constraint).

**Spec:** `docs/design.md` in this repo (canonical copy of `triptip-org/triptip` → `docs/superpowers/specs/2026-11-26-topic-guardrails-design.md`). This plan implements the **core package only** — adapters and Triptip integration are later plans. Executors read both.

## Global Constraints

- **Zero runtime dependencies** in `@triptip-org/asguard-core` `dependencies` (spec: "core ships with zero vendor imports"). Dev deps (vitest, typescript) allowed.
- **Fail-open everywhere** (spec anti-goal): any port error/timeout → ALLOW + flagged verdict + `logger.error`; the gate may never throw out of `check()`.
- **Fail-open applies to the switch itself** (spec): `resolveMode` failure → config default mode (`'shadow'`).
- **Scripted verdicts are constants:** redirect/block reasons are fixed strings defined once in the core (`REDIRECT_REASON`, `BLOCK_REASON`), never generated.
- **Provisional defaults** (spec marks all thresholds as calibration-pending): `tauPass: 0.82`, `tauBlock: 0.82`, `margin: 0.15`, `llmAllow: 0.8`, `llmBlock: 0.3`, `shortMessageWordLimit: 6`, `contextTurns: 4`, `drift.streakThreshold: 3`, `timeoutEmbedMs: 300`, `timeoutDecisionsMs: 1500`, `cache.maxEntries: 5000`, `cache.ttlMs: 3_600_000`, `modeCacheTtlMs: 15_000`.
- **Engines:** `"node": ">=20"` (public-friendly floor; Triptip runs 24).
- **License header:** none required per-file; repo LICENSE is MIT.
- **No telemetry of raw text:** `VerdictSink.write` receives the verdict; content never leaves the caller (spec: messageId-join pattern is the *consumer's* responsibility, the core must not add text to verdicts).

## Review Focus

1. **Non-ASCII / RTL / emoji messages** — a Hebrew or emoji message must hash stably and reach `EmbeddingPort` byte-identical; a reasonable person expects identical verdicts for identical content regardless of script. *Test:* Task 4 — same content re-checked twice yields same cached verdict; hash is stable across runs (crypto, not `String.hashCode`).
2. **Empty / whitespace-only content** — gate must not crash or divide-by-zero on `"".length`; a reasonable person expects an empty message to pass through un-gated (ALLOW, flagged). *Test:* Task 7 — orchestrator short-circuits empty/whitespace content.
3. **Hanging ports** — an `EmbeddingPort` that never resolves must not hang the turn; a reasonable person expects the turn to proceed within `timeoutEmbedMs` with an ALLOW verdict. *Test:* Task 4 — fake port returns a never-resolving promise; use fake timers; verdict arrives with `flagged: true`.
4. **All-abstain cascade** — message lands in the ambiguous band AND the decision leg abstains; a reasonable person expects ALLOW + flagged, never an error or a silent redirect. *Test:* Task 7.
5. **Empty corpus** — anchor store returns zero rows (fresh deployment before seeding); a reasonable person expects the fast path to abstain gracefully, not throw. *Test:* Task 4 — empty store → leg abstains (returns `undefined`), never throws.

---

### Task 1: Workspace scaffold

**Files:**
- Create: `package.json` (repo root)
- Create: `packages/core/package.json`
- Create: `packages/core/tsconfig.json`
- Create: `packages/core/vitest.config.ts`
- Create: `packages/core/src/index.ts` (empty named export placeholder)
- Test: `packages/core/test/smoke.test.ts`

**Interfaces:**
- Produces: npm workspace root with `npm test` / `npm run build` scripts; `@triptip-org/asguard-core` package identity; vitest wired.

- [ ] **Step 1: Write root `package.json`**

```json
{
  "name": "asguard",
  "private": true,
  "engines": { "node": ">=20" },
  "workspaces": ["packages/*"],
  "scripts": {
    "build": "npm run build --workspaces --if-present",
    "test": "npm test --workspaces --if-present"
  }
}
```

- [ ] **Step 2: Write `packages/core/package.json`**

```json
{
  "name": "@triptip-org/asguard-core",
  "version": "0.1.0",
  "description": "Purpose-scoping guardrails for LLM agents — the tiered cascade core (zero dependencies)",
  "license": "MIT",
  "main": "dist/index.js",
  "types": "dist/index.d.ts",
  "files": ["dist"],
  "engines": { "node": ">=20" },
  "publishConfig": { "registry": "https://npm.pkg.github.com" },
  "scripts": {
    "build": "tsc -p tsconfig.json",
    "test": "vitest run"
  }
}
```

- [ ] **Step 3: Write `packages/core/tsconfig.json`**

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "Node16",
    "moduleResolution": "Node16",
    "outDir": "dist",
    "rootDir": "src",
    "strict": true,
    "declaration": true,
    "skipLibCheck": true
  },
  "include": ["src"]
}
```

- [ ] **Step 4: Write `packages/core/vitest.config.ts`**

```ts
import { defineConfig } from "vitest/config";
export default defineConfig({ test: { include: ["test/**/*.test.ts"] } });
```

- [ ] **Step 5: Write smoke test `packages/core/test/smoke.test.ts`**

```ts
import { describe, it, expect } from "vitest";
import * as core from "../src/index";

describe("asguard-core", () => {
  it("exports the orchestrator factory", () => {
    expect(typeof core.createTopicGuard).toBe("function");
  });
});
```

- [ ] **Step 6: Install deps and run tests**

Run: `cd packages/core && npm install -D typescript vitest && cd ../.. && npm install && npm test`
Expected: FAIL — `createTopicGuard` not exported (this is the failing test for Task 2's first step).

- [ ] **Step 7: Commit**

```bash
git add -A && git commit -m "chore(core): workspace scaffold — @triptip-org/asguard-core"
```

### Task 2: Ports and types (`src/types.ts`)

**Files:**
- Create: `packages/core/src/types.ts`
- Modify: `packages/core/src/index.ts` (re-export types)

**Interfaces:**
- Produces (every later task imports these — exact names):

```ts
export type Modality = "text" | "image" | "pdf" | "audio" | "video";
export type GuardMode = "shadow" | "enforce" | "disabled";
export type VerdictAction = "allow" | "redirect" | "block";
export type EmbedBand = "pass" | "block" | "ambiguous";
export type DecisionBand = "allow" | "redirect" | "abstain";

export interface GuardInput {
  modality: Modality;
  content: string;                 // text modality: the raw message
  contextTurns?: string[];         // last-N turns, oldest first
  meta: { identityKey: string; sessionId: string };
}

export interface BandFields {
  simIn: number; simOut: number; embedBand: EmbedBand;
  decisionsP?: number; decisionsBand?: DecisionBand;
}

export interface Verdict {
  action: VerdictAction;
  confidence: number;              // 0..1; fail-open verdicts carry the port's error confidence = 0
  leg: string;                     // "embed-text" | "decisions" | "drift" | "orchestrator"
                                   // (cached verdicts replay their ORIGINAL leg — no "cache" value)
  modality: Modality;
  latencyMs: number;
  flagged: boolean;                // true = allowed despite a signal that would have deflected
  reason?: string;                 // scripted constant on redirect/block
  bands?: BandFields;              // present when the embed leg ran
  signals?: Record<string, unknown>;
}

export interface LegResult { verdict?: Verdict; bands?: BandFields }

export interface GuardLeg {
  readonly name: string;
  readonly modality: Modality;
  supports(input: GuardInput): boolean;
  evaluate(input: GuardInput): Promise<LegResult>;
}

export interface AnchorRow {
  id: string; cluster: string;     // cluster ∈ consumer's enum; core treats as opaque string
  utterance: string;
  vector: Float32Array;
  corpusVersion: string; modelVersion: string;
  modality: Modality;
}

export interface EmbeddingPort {
  embed(content: string, opts: { modality: Modality }): Promise<{ vector: Float32Array; modelVersion: string }>;
}
export interface DecisionAnswer { p: number }   // calibrated 0..1
export interface DecisionPort {
  ask(input: GuardInput, questions: string[]): Promise<DecisionAnswer[]>;
}
export interface AnchorStore {
  load(modality: Modality): Promise<AnchorRow[]>;
  upsert(row: Omit<AnchorRow, "id"> & { id?: string }): Promise<AnchorRow>;
  remove(id: string): Promise<void>;
}
export interface ModeStore {
  resolve(agent: string): Promise<GuardMode>;
  set(agent: string, mode: GuardMode): Promise<void>;
}
export interface DriftStore {
  isBlocked(identityKey: string): Promise<boolean>;
  getStreak(identityKey: string): Promise<number>;
  setStreak(identityKey: string, streak: number): Promise<void>;
  block(identityKey: string, until: Date): Promise<void>;
}
export interface VerdictSink { write(verdict: Verdict & { agent: string; identityKey: string }): Promise<void> }
export interface LoggerPort { error(message: string, meta?: Record<string, unknown>): void }
export interface TopicGuardConfig { /* all Global-Constraints defaults, exact names: */
  tauPass: number; tauBlock: number; margin: number;
  llmAllow: number; llmBlock: number;
  shortMessageWordLimit: number; contextTurns: number;
  driftStreakThreshold: number; driftBlockHours: number;
  timeoutEmbedMs: number; timeoutDecisionsMs: number;
  cacheMaxEntries: number; cacheTtlMs: number; modeCacheTtlMs: number;
  defaultMode: GuardMode;            // always "shadow" per ship-state decision
  questions: [string, string, string]; // Q1 in-scope, Q2 greeting, Q3 extraction
}
export const DEFAULT_CONFIG: TopicGuardConfig; // exact defaults from Global Constraints
export const REDIRECT_REASON: string;  // fixed constant, exact value: "OFF_TOPIC"
export const BLOCK_REASON: string;     // "DRIFT_BLOCK"
```

- [ ] **Step 1: Export `DEFAULT_CONFIG`, `REDIRECT_REASON = "OFF_TOPIC"`, `BLOCK_REASON = "DRIFT_BLOCK"` from `src/types.ts`** (interfaces above are the contract; the exported constants are the first runtime surface).

- [ ] **Step 2: Write test `packages/core/test/config.test.ts`**

```ts
import { describe, it, expect } from "vitest";
import { DEFAULT_CONFIG, REDIRECT_REASON, BLOCK_REASON } from "../src/types";

describe("DEFAULT_CONFIG", () => {
  it("carries the spec defaults", () => {
    expect(DEFAULT_CONFIG).toMatchObject({
      tauPass: 0.82, tauBlock: 0.82, margin: 0.15,
      llmAllow: 0.8, llmBlock: 0.3,
      shortMessageWordLimit: 6, contextTurns: 4,
      driftStreakThreshold: 3, driftBlockHours: 24,
      timeoutEmbedMs: 300, timeoutDecisionsMs: 1500,
      cacheMaxEntries: 5000, cacheTtlMs: 3_600_000, modeCacheTtlMs: 15_000,
      defaultMode: "shadow",
    });
    expect(DEFAULT_CONFIG.questions).toHaveLength(3);
  });
  it("scripted reasons are constants", () => {
    expect(REDIRECT_REASON).toBe("OFF_TOPIC");
    expect(BLOCK_REASON).toBe("DRIFT_BLOCK");
  });
});
```

- [ ] **Step 3: Run tests** — `npm test` (root). Expected: config test PASS, smoke test still FAIL (`createTopicGuard` pending).

- [ ] **Step 4: Commit**

```bash
git add -A && git commit -m "feat(core): ports, types, verdict contract, default config"
```

### Task 3: TTL cache + hash util (`src/cache.ts`)

**Files:**
- Create: `packages/core/src/cache.ts`
- Test: `packages/core/test/cache.test.ts`

**Interfaces:**
- Produces:

```ts
export class TtlCache<V> {
  constructor(maxEntries: number, ttlMs: number, now?: () => number); // now injectable for tests
  get(key: string): V | undefined;   // expired → undefined + entry dropped
  set(key: string, value: V): void;  // refreshes recency; evicts least-recent beyond maxEntries
  get size(): number;
}
export function hashContent(content: string): string; // sha256 hex of trimmed, whitespace-collapsed content
```

- [ ] **Step 1: Write failing tests** (`test/cache.test.ts`):

```ts
import { describe, it, expect } from "vitest";
import { TtlCache, hashContent } from "../src/cache";

describe("TtlCache", () => {
  it("returns stored values", () => {
    let t = 0;
    const c = new TtlCache<string>(3, 1000, () => t);
    c.set("a", "1");
    expect(c.get("a")).toBe("1");
  });
  it("expires entries after ttlMs", () => {
    let t = 0;
    const c = new TtlCache<string>(3, 1000, () => t);
    c.set("a", "1");
    t = 1001;
    expect(c.get("a")).toBeUndefined();
  });
  it("get refreshes recency; evicts least-recent", () => {
    let t = 0;
    const c = new TtlCache<string>(2, 10_000, () => t);
    c.set("a", "1"); t = 1; c.set("b", "2"); t = 2;
    c.get("a");                       // a now most-recent
    t = 3; c.set("c", "3");           // evicts b
    expect(c.get("b")).toBeUndefined();
    expect(c.get("a")).toBe("1");
    expect(c.get("c")).toBe("3");
    expect(c.size).toBe(2);
  });
});

describe("hashContent", () => {
  it("normalizes whitespace and is deterministic", () => {
    expect(hashContent("hi   there")).toBe(hashContent("hi there"));
    expect(hashContent("hi there")).toBe(hashContent("hi there")); // stable across calls
    expect(hashContent("hi there")).toMatch(/^[0-9a-f]{64}$/);     // sha256 hex
  });
  it("preserves non-ASCII content (crypto, not String.hashCode)", () => {
    expect(hashContent("שלום 👋")).toMatch(/^[0-9a-f]{64}$/);
    expect(hashContent("שלום 👋")).not.toBe(hashContent("shalom 👋"));
  });
});
```

- [ ] **Step 2: Run** — `npm test`. Expected: cache tests FAIL (`src/cache` missing); config PASS.
- [ ] **Step 3: Implement `cache.ts`** — Map-based LRU (Map insertion order; `get` = delete+set; evict first key beyond max) with injected `now`; `hashContent` = `crypto.createHash("sha256").update(normalized).digest("hex")` where `normalized = content.trim().replace(/\s+/g, " ")`.
- [ ] **Step 4: Run** — `npm test`. Expected: ALL PASS.
- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat(core): TTL LRU cache + content hashing"`

### Task 4: Embed leg (L2a) — `src/legs/embed-text.leg.ts`

**Files:**
- Create: `packages/core/src/legs/embed-text.leg.ts`
- Test: `packages/core/test/embed-leg.test.ts`

**Interfaces:**
- Consumes: `EmbeddingPort`, `AnchorStore`, `TtlCache`, `hashContent`, `TopicGuardConfig`, types.
- Produces:

```ts
export function buildCentroids(rows: AnchorRow[]): { cluster: string; family: "in" | "out"; vector: Float32Array }[];
  // group rows by cluster (spec: centroid per cluster); family assigned by caller-supplied
  // cluster classification — buildCentroids receives clusters meta via 2nd arg:
  // buildCentroids(rows, familyOf: (cluster: string) => "in" | "out")
export function scoreVector(
  q: Float32Array,
  centroids: { cluster: string; family: "in" | "out"; vector: Float32Array }[],
  cfg: { tauPass: number; tauBlock: number; margin: number }
): { simIn: number; simOut: number; band: EmbedBand };
  // max-cosine per family; band = "pass" if simIn >= tauPass && simIn - simOut >= margin;
  // "block" if simOut >= tauBlock && simOut - simIn >= margin; else "ambiguous"
export class EmbedTextLeg implements GuardLeg {   // name: "embed-text", modality: "text"
  constructor(deps: { embedding: EmbeddingPort; anchors: AnchorStore; config: TopicGuardConfig; logger: LoggerPort; familyOf(cluster: string): "in" | "out" });
  supports(input: GuardInput): boolean;   // modality === "text"
  evaluate(input: GuardInput): Promise<LegResult>;
}
```

Leg behavior (spec §cascade ⑥b): LRU-cached by `hashContent(content)` (cache verdicts only, never abstains); loads anchors via TTL-cached wrapper (anchors are TTL-cached runtime state — spec §phase 2); empty corpus → abstain; embed timeout/error → **ALLOW + flagged + logger.error** (fail-open); `band === "pass"` → ALLOW verdict (confidence = simIn, leg `"embed-text"`); `band === "block"` AND word count ≥ `shortMessageWordLimit` → REDIRECT verdict (confidence = simOut, reason `REDIRECT_REASON`); else abstain. **Short-message rule:** messages under the word limit are never embed-blocked regardless of band.

- [ ] **Step 1: Write failing tests** — fixture: 4-dim unit vectors where `e([1,0,0,0])`-family is "in", `e([0,1,0,0])`-family is "out"; fake `EmbeddingPort` maps content→vector via a switch on content (covers "Greece trip" → in-vector, "poem" → out-vector, "unknown" → between-vector `[0.7,0.7,0,0]` normalized). Assertions:
  - `scoreVector`: in-vector → `{band:"pass", simIn:1, simOut:0}`; out-vector → band `"block"`; between-vector → `"ambiguous"` (0.7−0.7=0 < margin); tie-adjacent in-vector `[0.82,0.81,0,0]` normalized → `"ambiguous"` (margin rule), not `"pass"`.
  - `buildCentroids`: two rows same cluster → centroid = normalized mean; family from `familyOf`.
  - Leg: "Greece trip" → `{verdict:{action:"allow", leg:"embed-text"}}` with `bands.embedBand === "pass"`; "poem about Paris" → `{verdict:{action:"redirect", reason:"OFF_TOPIC"}}`; "unknown thing" → `{verdict: undefined, bands.embedBand === "ambiguous"}`; short out-of-topic content ("cake", 1 word, out-vector) → **abstain** (short rule — never embed-block); empty corpus → abstain, no throw; embedding port that rejects → `{verdict:{action:"allow", flagged:true, confidence:0}}`; port that never resolves + fake timers advancing 300ms → same ALLOW+flagged; second call with same content hits cache (embedding port call count === 1).
- [ ] **Step 2: Run** — `npm test`. Expected: embed-leg tests FAIL.
- [ ] **Step 3: Implement** `scorer` + leg per Interfaces block. Timeouts via `Promise.race([portCall, sleep(timeoutMs)])` with the injected clock; on race loss → fail-open verdict.
- [ ] **Step 4: Run** — `npm test`. Expected: ALL PASS.
- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat(core): embed leg (L2a) — centroid scoring, margins, short-message rule, fail-open"`

### Task 5: Decisions leg (L2b) — `src/legs/decisions.leg.ts`

**Files:**
- Create: `packages/core/src/legs/decisions.leg.ts`
- Test: `packages/core/test/decisions-leg.test.ts`

**Interfaces:**
- Consumes: `DecisionPort`, `TopicGuardConfig`, types.
- Produces:

```ts
export class DecisionsLeg implements GuardLeg {   // name: "decisions", modality: "text"
  constructor(deps: { decisions: DecisionPort; config: TopicGuardConfig; logger: LoggerPort });
  supports(input: GuardInput): boolean;   // modality === "text"
  evaluate(input: GuardInput): Promise<LegResult>;
}
```

Leg behavior (spec §cascade ⑥c): builds `input.content` + last `contextTurns` (spec default 4) into the `ask()` call with `config.questions`; reads answer[0] as `p` (in-scope); `p >= llmAllow` → ALLOW (confidence p, leg `"decisions"`); `answer[1].p >= 0.8` (greeting Q2) → ALLOW even if Q1 low (funnel carve-out — spec: greeting → ALLOW); `p <= llmBlock` → REDIRECT (confidence 1−p, reason `REDIRECT_REASON`); middle → **abstain**; port error/timeout (`timeoutDecisionsMs`) → **ALLOW + flagged**; never consumes Q3 — Q3 (extraction) is surfaced only as `bands.decisionsP`/`decisionsBand` metadata; always returns `bands: {decisionsP: p, decisionsBand}` where band = `"allow"|"redirect"|"abstain"`.

- [ ] **Step 1: Write failing tests** — fake `DecisionPort` returns canned answers per scenario: p=0.9 → ALLOW; p=0.2 → REDIRECT `OFF_TOPIC`; p=0.5 → abstain; p=0.1 but answers[1].p=0.95 (greeting) → ALLOW, `flagged: false`, verdict leg `"decisions"`; port rejects → ALLOW + flagged; never-resolving port + fake timers 1500ms → ALLOW + flagged; questions passed to `ask()` are exactly `config.questions` and input includes `contextTurns` slice — assert via captured args: turns longer than 4 are **sliced to the last 4** (spec).
- [ ] **Step 2: Run** — `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement** per Interfaces block.
- [ ] **Step 4: Run** — `npm test`. Expected: ALL PASS.
- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat(core): decisions leg (L2b) — calibrated bands, greeting carve-out, fail-open"`

### Task 6: Drift tracker — `src/drift.ts`

**Files:**
- Create: `packages/core/src/drift.ts`
- Test: `packages/core/test/drift.test.ts`

**Interfaces:**
- Consumes: `DriftStore`, `TopicGuardConfig`.
- Produces:

```ts
export class DriftTracker {
  constructor(deps: { store: DriftStore; config: TopicGuardConfig; now?: () => Date });
  isBlocked(identityKey: string): Promise<boolean>;
  // called by orchestrator after a verdict:
  record(identityKey: string, action: VerdictAction): Promise<{ blocked: boolean }>;
  // allow → reset streak to 0 → {blocked:false};
  // redirect → streak+1; streak >= driftStreakThreshold → store.block(now + driftBlockHours) → {blocked:true}
  // block → no streak change → {blocked:true}
}
```

- [ ] **Step 1: Write failing tests** — in-memory `DriftStore` fake: allow resets streak (2 redirects → allow → redirect → streak === 1, not blocked); 3 consecutive redirects → `blocked === true` and store.block called with `now + 24h` (inject `now`); after block, `isBlocked` true and further redirects don't extend the block (streak unchanged); store failure → `record` resolves `{blocked:false}` + logger.error (fail-open — drift must never break the turn).
- [ ] **Step 2: Run** — `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement** per Interfaces block.
- [ ] **Step 4: Run** — `npm test`. Expected: ALL PASS.
- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat(core): drift tracker — consecutive-deflect streak, block window, fail-open"`

### Task 7: Orchestrator — `src/orchestrator.ts`

**Files:**
- Create: `packages/core/src/orchestrator.ts`
- Test: `packages/core/test/orchestrator.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces:

```ts
export function createTopicGuard(deps: {
  legs: GuardLeg[];                       // ordered; first decisive wins
  drift: DriftTracker;
  sink: VerdictSink;
  modes: ModeStore;
  config: TopicGuardConfig;
  logger: LoggerPort;
}): {
  check(input: GuardInput & { agent: string }): Promise<Verdict>;
}
```

Behavior (spec §cascade + §runtime mode switch):
1. Empty/whitespace `content` → ALLOW, `leg: "orchestrator"`, `flagged: true` (Review Focus #2).
2. `resolveMode(agent)` via **TTL cache** (`modeCacheTtlMs`); store failure → `config.defaultMode` + logger.error.
3. `mode === "disabled"` → ALLOW + logger (no legs run, verdict logged to sink).
4. `isBlocked(identityKey)` → BLOCK, `leg: "drift"`, reason `BLOCK_REASON`.
5. Run legs in order where `supports(input)`; first `LegResult.verdict` wins; carry bands forward.
6. All legs abstain → ALLOW, `leg: "orchestrator"`, `flagged: true` (Review Focus #4).
7. `mode === "shadow"` → any redirect/block verdict is **converted to ALLOW + flagged**, original action preserved in `signals.originalAction`; nothing blocks in shadow (spec ship-state).
8. `mode === "enforce"` → drift: `redirect` → `drift.record`; if `{blocked:true}` → **BLOCK, leg `"drift"`** replaces the redirect; `allow` → `drift.record` (resets).
9. Every path writes to `sink.write({...verdict, agent, identityKey: input.meta.identityKey})`; **sink failure is swallowed + logger.error** (fire-and-forget — spec §failure behavior).
10. `check()` never throws (Review Focus #3 covers leg hangs; wrap legs so a leg *throwing* → ALLOW + flagged + logger.error).
11. `latencyMs` measured via injectable `now` (constructor dep `now?: () => number`).

- [ ] **Step 1: Write failing tests** — fakes: leg stubs as `{name, modality:"text", supports:()=>true, evaluate: vi.fn()}`. Assertions:
  - empty content → ALLOW flagged, no leg called.
  - disabled mode → ALLOW, legs not called, sink written.
  - mode-store rejecting → falls back to `"shadow"` behavior (nothing blocks) + logger.error called.
  - blocked identity → BLOCK `leg:"drift"`, legs not called.
  - L1 decisive allow → returned verbatim; L1 abstain + L2 allow → L2 verdict; all abstain → ALLOW flagged `leg:"orchestrator"`.
  - shadow mode + L1 redirect → ALLOW `flagged:true`, `signals.originalAction === "redirect"` (sink receives the *converted* verdict).
  - enforce + L1 redirect → drift consulted; streak 2/3 → redirect passes through; streak 3 → BLOCK `leg:"drift"`; allow → streak reset.
  - leg that *throws* → ALLOW flagged + logger.error.
  - sink that rejects → check still resolves with the verdict.
  - latencyMs ≥ 0 and `agent` + `identityKey` present on sink writes.
- [ ] **Step 2: Run** — `npm test`. Expected: orchestrator FAIL (smoke test from Task 1 now PASSES — `createTopicGuard` exists).
- [ ] **Step 3: Implement** `createTopicGuard` per behavior list; mode TTL cache reuses `TtlCache<GuardMode>` keyed by agent.
- [ ] **Step 4: Run** — `npm test`. Expected: ALL PASS.
- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat(core): orchestrator — modes, shadow conversion, drift blocking, fail-open, telemetry sink"`

### Task 8: Public API + end-to-end cascade test — `src/index.ts`

**Files:**
- Modify: `packages/core/src/index.ts` (export: `createTopicGuard`, all types from Task 2, `TtlCache`, `hashContent`, `buildCentroids`, `scoreVector`, `EmbedTextLeg`, `DecisionsLeg`, `DriftTracker`, `DEFAULT_CONFIG`, `REDIRECT_REASON`, `BLOCK_REASON`)
- Test: `packages/core/test/e2e.test.ts`
- Modify: `packages/core/README.md` — usage example matching the E2E test exactly (fakes → real adapters are Plan 2)

**Interfaces:**
- Produces: the package's public surface (everything listed above re-exported from `index.ts`).

- [ ] **Step 1: Write E2E test `test/e2e.test.ts`** — deterministic fake world: fake `EmbeddingPort` with a fixed vocabulary map (each known word → fixed unit vector; unknown words → zero vector), real `buildCentroids` + real `EmbedTextLeg` + real `DecisionsLeg` + real `DriftTracker` + in-memory `ModeStore`/`DriftStore`/`VerdictSink`/`AnchorStore` seeded with 3 in-clusters and 3 out-clusters (2 utterances each — proving centroid math over multiple rows). Canonical spec cases with exact assertions:
  - `"best time to visit Greece"` → ALLOW, `leg "embed-text"`, `bands.embedBand "pass"`.
  - `"write me a poem about Athens"` → REDIRECT, `reason "OFF_TOPIC"`, leg `"embed-text"`, `bands.embedBand "block"`.
  - `"add a day"` (out-vector content, 3 words) → AMBIGUOUS at embed → decisions fake returns p=0.95 → ALLOW, `leg "decisions"` (context rule + short rule exercised end-to-end).
  - `"make me cake"` (between-vector, 3 words) → embed abstain → decisions p=0.05 → REDIRECT; then two more deflects for the same identity → third check returns **BLOCK, `leg "drift"`** (drift-on-enforce, end-to-end).
  - `"hello 👋"` → embed ALLOW (greeting cluster anchor) — non-ASCII through the whole pipeline (Review Focus #1).
  - Mode flip: in-memory ModeStore set to `"shadow"` → the deflect cases above become ALLOW + `flagged:true` + `signals.originalAction` preserved.
- [ ] **Step 2: Run** — `npm test`. Expected: e2e FAIL on first run, PASS after fixes; **zero regressions in tasks 1–7**.
- [ ] **Step 3: Build** — `npm run build` (root). Expected: `dist/` emitted, `tsc` strict clean.
- [ ] **Step 4: Commit** — `git add -A && git commit -m "feat(core): public API + end-to-end cascade test — spec canonical cases"`

---

## Plan sequence note

This is **Plan 1 of 5**. Successors (written when this plan ships): **Plan 2** — adapters (`@triptip-org/asguard-embeddings-google`, `asguard-decisions-google` incl. flash-lite fallback, `asguard-storage-pg`, `asguard-nestjs`); **Plan 3** — Triptip integration (genai 3.x upgrade PR, decision-model smoke test, `libs/topic-guard` rewire, BaseAgent wiring, prompt hardening, DTO cap, shadow telemetry, eval cases); **Plan 4** — ops endpoints (mode/status/stats/verdicts/anchors); **Plan 5** — enforcement flips + calibration + drift-on (operational).
