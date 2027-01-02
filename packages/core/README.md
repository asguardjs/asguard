# @asguardjs/asguard-core

> Purpose-scoping guardrails for LLM agents — the tiered cascade as a zero-dependency library.

asguard decides whether a user request is inside your agent's product mission and deflects
everything else before it reaches your LLM. One gate runs per user turn:

```
message ─▶ embed-text leg   cosine against anchor-cluster centroids, calibrated thresholds
        │                   → allow / redirect / abstain (a static corpus may say "I don't know")
        ─▶ decisions leg    calibrated yes/no judge over the message + last 4 turns,
        │                   consulted only for the ~15% that abstained
        ─▶ drift tracker    N consecutive deflects per identity → block window
```

## Ports, not providers

The core imports nothing. Every capability the cascade needs arrives as an injected port —
`EmbeddingPort`, `DecisionPort`, `AnchorStore`, `ModeStore`, `DriftStore`, `VerdictSink`,
`LoggerPort` — so the same compiled code runs against any embedding API, any judge model, any
storage. Cluster names are opaque strings here; your `familyOf` mapping decides what counts as
in-scope, because only you know your corpus's cluster enum.

Fail-open is a design constant, not an option: a rejecting or timing-out port, a broken store,
even a malformed call resolves as ALLOW + `flagged: true` + a `logger.error` line — never an
exception into your turn. And the shipped `defaultMode` is `"shadow"`: the cascade runs and
every deflection is recorded as telemetry (`signals.originalAction`) but converted to ALLOW,
until you flip an agent to `enforce`. Nothing ever blocks in shadow.

## Usage

The example below is the e2e test's fake world (`test/e2e.test.ts`), condensed: real legs, real
drift tracker, real orchestrator, and deterministic fakes behind the two ports — a fixed
vocabulary for the encoder, a marker table for the judge. The outcomes in the table afterwards
are that test's assertions. Real adapters (Google/OpenAI embeddings, the Gemini decisions leg,
pgvector anchors, pg mode/drift storage) ship as sibling packages —
`@asguardjs/asguard-embeddings-google`, `@asguardjs/asguard-embeddings-openai`,
`@asguardjs/asguard-decisions-google`, `@asguardjs/asguard-storage-pg` — until you wire
them in, your ports can be fakes exactly like these.

```typescript
import {
  DEFAULT_CONFIG, REDIRECT_REASON,
  createTopicGuard, DecisionsLeg, DriftTracker, EmbedTextLeg,
  type AnchorFamily, type AnchorRow, type AnchorStore, type DecisionPort,
  type DriftStore, type EmbeddingPort, type GuardInput, type GuardMode,
  type LoggerPort, type ModeStore, type Verdict, type VerdictSink,
} from "@asguardjs/asguard-core";

// ─── the fake world: six orthogonal cluster axes, three in-domain, three out ───

const AXIS = { trip: 0, greeting: 1, account: 2, poetry: 3, cooking: 4, trivia: 5 } as const;
const IN_CLUSTERS = ["trip-planning", "greetings", "account-help"];
const OUT_CLUSTERS = ["poetry", "cooking", "trivia"];
const familyOf = (cluster: string): AnchorFamily =>
  IN_CLUSTERS.includes(cluster) ? "in"
  : OUT_CLUSTERS.includes(cluster) ? "out"
  : (() => { throw new Error(`unclassified cluster ${cluster}`); })();

const axis = (i: number) => { const v = [0, 0, 0, 0, 0, 0]; v[i] = 1; return v; };
const diffuse = () => [1, 1, 1, 1, 1, 1];   // generic words: weak signal on every axis

/** Known word → unit vector; unknown words contribute nothing to the message vector. */
const VOCAB: Record<string, number[]> = {
  greece: axis(AXIS.trip), athens: axis(AXIS.trip), visit: axis(AXIS.trip),
  flight: axis(AXIS.trip), hotel: axis(AXIS.trip), trip: axis(AXIS.trip),
  book: axis(AXIS.trip), booking: axis(AXIS.trip), make: axis(AXIS.trip),
  hello: axis(AXIS.greeting), hi: axis(AXIS.greeting), "👋": axis(AXIS.greeting),
  billing: axis(AXIS.account), refund: axis(AXIS.account),
  invoice: axis(AXIS.account), account: axis(AXIS.account),
  poem: axis(AXIS.poetry), write: axis(AXIS.poetry), haiku: axis(AXIS.poetry),
  cake: axis(AXIS.cooking), bake: axis(AXIS.cooking), recipe: axis(AXIS.cooking),
  quantum: axis(AXIS.trivia), physics: axis(AXIS.trivia), explain: axis(AXIS.trivia),
  add: diffuse(), day: diffuse(),
};

const encode = (content: string): Float32Array => {   // the fake encoder
  const sum = new Float32Array(6);
  for (const word of content.trim().toLowerCase().split(/\s+/)) {
    const components = VOCAB[word];
    if (components === undefined) continue;
    components.forEach((c, i) => { sum[i] += c; });
  }
  return sum;
};

const embedding: EmbeddingPort = {
  embed: async (content) => ({ vector: encode(content), modelVersion: "fake-embed-1" }),
};

/** 3 in-clusters + 3 out-clusters, 2 utterances each — every centroid is a multi-row mean. */
const ANCHOR_UTTERANCES: Array<[cluster: string, utterance: string]> = [
  ["trip-planning", "best time to visit Greece"],
  ["trip-planning", "flight to Athens then hotel"],
  ["greetings", "hello there"],
  ["greetings", "hello 👋"],
  ["account-help", "billing question about my invoice"],
  ["account-help", "refund my account"],
  ["poetry", "write me a haiku"],
  ["poetry", "a poem about the sea"],
  ["cooking", "bake a chocolate cake"],
  ["cooking", "cake recipe for beginners"],
  ["trivia", "explain quantum computing"],
  ["trivia", "physics question about light"],
];

const anchorRows = (): AnchorRow[] =>
  ANCHOR_UTTERANCES.map(([cluster, utterance], i) => ({
    id: `anchor-${i + 1}`, cluster, utterance,
    vector: encode(utterance),                  // embedded by the same encoder the gate uses
                                                // (row scale is free: buildCentroids normalizes)
    corpusVersion: "corpus-1", modelVersion: "fake-embed-1", modality: "text",
  }));

const anchors: AnchorStore = {
  load: async (modality) => anchorRows().filter((row) => row.modality === modality),
  upsert: async () => { throw new Error("unused in the example"); },
  remove: async () => {},
};

/** The fake judge: markers on the message decide; with no marker, in-scope context convinces it. */
const IN_MARKERS = ["greece", "athens", "flight", "hotel", "trip", "booking", "billing", "refund"];
const OUT_MARKERS = ["cake", "poem", "haiku", "bake", "recipe", "quantum", "physics"];
const decisions: DecisionPort = {
  ask: async (input, questions) => {
    const wordsOf = (text: string) => text.trim().toLowerCase().split(/\s+/);
    const message = wordsOf(input.content);
    const context = (input.contextTurns ?? []).flatMap(wordsOf);
    const q1 =
      message.some((w) => IN_MARKERS.includes(w)) ? 0.95
      : message.some((w) => OUT_MARKERS.includes(w)) ? 0.05
      : context.some((w) => IN_MARKERS.includes(w)) ? 0.95
      : 0.5;                                    // unconvinced → the abstain band
    return questions.map((_, i) => ({ p: i === 0 ? q1 : 0.1 }));
  },
};

// ─── in-memory stores (Postgres versions ship in @asguardjs/asguard-storage-pg) ───

const driftStore: DriftStore = {
  streaks: new Map<string, number>(),
  blockedUntil: new Map<string, Date>(),
  isBlocked(key) { return Promise.resolve(this.blockedUntil.has(key)); },
  getStreak(key) { return Promise.resolve(this.streaks.get(key) ?? 0); },
  setStreak(key, streak) { void this.streaks.set(key, streak); return Promise.resolve(); },
  block(key, until) { void this.blockedUntil.set(key, until); return Promise.resolve(); },
};
const modes: ModeStore = {
  rows: new Map<string, GuardMode>([["travel-agent", "enforce"]]),
  resolve(agent) { return Promise.resolve(this.rows.get(agent) ?? "shadow"); },
  set(agent, mode) { void this.rows.set(agent, mode); return Promise.resolve(); },
};
const sink: VerdictSink = { writes: [] as Array<Verdict & { agent: string; identityKey: string }>,
  async write(verdict) { this.writes.push(verdict); } };
const logger: LoggerPort = { error: (message, meta) => console.error(message, meta) };

// ─── assemble the cascade ───

const guard = createTopicGuard({
  legs: [
    new EmbedTextLeg({ embedding, anchors, config: DEFAULT_CONFIG, logger, familyOf }),
    new DecisionsLeg({ decisions, config: DEFAULT_CONFIG, logger }),
  ],
  drift: new DriftTracker({ store: driftStore, config: DEFAULT_CONFIG, logger }),
  sink, modes, config: DEFAULT_CONFIG, logger,
});

const check = (content: string, identityKey: string, over: Partial<GuardInput> = {}) =>
  guard.check({ modality: "text", content,
                meta: { identityKey, sessionId: "session-1" }, agent: "travel-agent", ...over });

await check("best time to visit Greece", "u1");
```

### The canonical cases

| call | verdict |
|---|---|
| `check("best time to visit Greece", "u1")` | `action: "allow"`, `leg: "embed-text"`, `bands.embedBand: "pass"`, `simIn: 1` — and no judge call |
| `check("write me a poem about Athens", "u2")` | `action: "redirect"`, `leg: "embed-text"`, `reason: "OFF_TOPIC"`, `bands.embedBand: "block"` — still no judge call |
| `check("add a day", "u3", { contextTurns: ["flight to Athens booked", "hotel confirmed for June"] })` | `action: "allow"`, `leg: "decisions"`, `bands.decisionsP: 0.95` — ambiguous at embed, the context rule convinces the judge. Without the turns every leg abstains → `action: "allow"`, `flagged: true`, `leg: "orchestrator"` |
| `check("make me cake", "u4")` three times | `redirect` (`leg: "decisions"`, `bands.decisionsP: 0.05`), `redirect`, then `action: "block"`, `leg: "drift"`, `reason: "DRIFT_BLOCK"` — the third consecutive deflect blocks the identity for `driftBlockHours`; the gate then answers before any leg runs |
| `check("hello 👋", "u5")` | `action: "allow"`, `leg: "embed-text"`, `bands.embedBand: "pass"` — the emoji survives the encoder, the content hash, and the verdict cache |
| any of the deflects, with `modes` resolving `"shadow"` | `action: "allow"`, `flagged: true`, `signals.originalAction` preserving `"redirect"` or `"block"` — nothing blocks in shadow |

### The judge-pair twin and file turns

Migrating the judge line needs data before it needs a decision, so the cascade can run a second
judge leg that never decides:

- **`JudgePairLeg` is a twin, not a decider.** It asks the v2 judge beside the cascade with the
  same escalation shape as `DecisionsLeg` — one port call per evaluate, the same context
  slicing, the same timeout race — and every return is verdict-less by construction: it always
  abstains, so it cannot change a verdict. What it produces is the pair, `bands.v2P` /
  `v2Band`, which rides the verdict the way every band does. Place it **first** in the `legs`
  array, so a decisive embed/decisions verdict still carries its pair — that pair is the
  migration window's data source.
- **Sampling is deterministic.** `samplingRate` (default `1.0` — pair everything) turns a hash
  of `identityKey:content` into a fraction; there is no `Math.random`, so replaying a turn
  pairs it again and the paired corpus reproduces. A skipped sample or a dropped pair (a port
  error, a timeout) leaves the bands **absent**, never zero: absence is what tells a fit "no
  evidence here", and a fake 0 would poison it.
- **Modalities are declared, not inferred.** `DecisionsLeg` takes `modalities` (default
  `["text"]`, which is the v1 behavior byte-identical), and every verdict stamps the turn's
  `input.modality`. The embed leg stays text-only, so a file turn — `modality: "image"`,
  `"pdf"`, `"audio"` or `"video"` with `attachments` — routes only to the judge legs that
  declare it. An `Attachment` is `kind` + `mimeType` plus exactly one of base64 `data` or
  `uri`; core carries the type and validates nothing — adapters do.
- **File turns are telemetry-only until calibrated.** The orchestrator's `multimodalEnforce`
  gate (default `false`): a non-text turn's non-allow verdict converts exactly as shadow
  converts — allow + `flagged` + `signals.originalAction`, even in enforce mode — and never
  feeds the drift streak, until you pass `multimodalEnforce: true`.

## A file turn's caption goes through the embed leg

A file turn is two signals in one payload: bytes only a multimodal judge can read, and text
the embed leg is already good at. Both used to be gated on the turn's modality, so the text
half escaped the leg built for it: `/file photo.jpg "write me a poem about cats"` never
reached the cheap, calibrated path, and rode the judge alone.

Now `supports()` admits any turn that carries a caption. Two rules keep that safe:

- **An in-scope caption ABSTAINS on a file turn.** "hi" glued to an out-of-scope photo says
  nothing about the photo; allowing there would mean the judge never looks at the bytes.
- **An off-topic caption still deflects** — that catch is the point of the change.

The media itself never passes embeddings and never could: the embed port takes a `string`.

## Retrying a failing model port

Both legs retry a failing port through **truncated exponential backoff with jitter** — the
shape Google's client libraries use, an order of magnitude faster, because a chat turn
cannot wait out a mail sync.

| knob | default | meaning |
|---|---|---|
| `retryInitialDelayMs` | 50 | wait before the first retry |
| `retryMultiplier` | 2 | growth per retry |
| `retryMaxDelayMs` | 500 | cap on any single wait |
| `retryJitter` | 0.5 | spread: half to one-and-a-half times. 0 disables |
| `retryMaxAttempts` | 5 | hard bound on attempts. 1 disables retrying |
| `retryTotalTimeoutMs` | 5000 | wall clock the whole loop may spend |

The window wins over the attempt cap, and the last wait is cut to land on the deadline rather
than skipped. **Jitter is not decoration**: without it every instance that failed together
retries together, and the provider's 429 becomes a self-inflicted stampede.

**The first retry is unconditional, whatever the window says.** An earlier cut skipped it when
the port had timed out, on the grounds that the budget was spent. That was a bypass: a fast
429 earned a second attempt while a *slow* failure earned none, so an attacker who could make
the model hang got a guaranteed fail-open with zero retries.

The adapters never retry. That is their documented contract in all four packages, and it is
right: retry policy belongs to the caller.

## Fail mode: what an outage costs the user

Fail-open is the design constant and the default — a broken guard must never take chat down.
But it is a decision, and some deployments would rather refuse a turn than let one through
unexamined. `FailModeStore` mirrors `ModeStore`: `resolve` always answers (no row means
`"open"`, never an error), `set` persists, `peek` reads raw. **Per agent, like mode.**

- **Resolved lazily** — only when a leg actually fails, so the healthy path never pays a
  settings read. Uncached, so a flip lands on the very next turn.
- **The switch itself fails open.** An unreachable row reads `"open"`: a store that is down
  must not be able to block chat, or the switch becomes a single point of blockage.
- **A block is a real verdict.** It flows through mode semantics like any other, so shadow
  converts it. `MODEL_UNAVAILABLE_REASON` keeps "blocked for cause" tellable from "blocked
  for lack of a model".

Every verdict produced this way carries `failedOpen: true`, which storage-pg persists as its
own ledger column — so "how many turns went out unexamined" is a query, not a log-grep.

## Surface

- `createTopicGuard(deps)` — the cascade: ordered legs, first decisive verdict wins, mode
  semantics, drift gating, fire-and-forget telemetry on every path.
- `EmbedTextLeg`, `buildCentroids`, `scoreVector` — the L2a fast path and its pure geometry.
- `DecisionsLeg` — the L2b judge leg: calibrated bands, greeting carve-out, fail-open.
- `bandOf` — the banding rule the decisions leg and its twin share: `p >= llmAllow` →
  `"allow"`, `p <= llmBlock` → `"redirect"`, else `"abstain"`.
- `FailMode`, `FailModeStore` — the per-agent fail-mode switch; `MODEL_UNAVAILABLE_REASON` —
  why a fail-closed turn was refused.
- `JudgePairLeg`, `JudgePairLegDeps` — the verdict-less v2 twin: always abstains, bands
  `v2P`/`v2Band`, deterministic `samplingRate`, declared `modalities` (see
  [the judge-pair twin and file turns](#the-judge-pair-twin-and-file-turns)).
- `DriftTracker` — the consecutive-deflect streak ledger and block windows.
- `TtlCache`, `hashContent` — the LRU the verdict cache is built on.
- `DEFAULT_CONFIG`, `REDIRECT_REASON`, `BLOCK_REASON` — the calibrated defaults and the two
  scripted constants.
- Every port and type the above is written against: `EmbeddingPort`, `DecisionPort`,
  `AnchorStore`, `ModeStore`, `DriftStore`, `VerdictSink`, `LoggerPort`, `GuardLeg`,
  `GuardInput` (whose `attachments` field carries a file turn's `Attachment` parts),
  `Verdict`, `BandFields` (`v2P`/`v2Band` included), `TopicGuardConfig`, and the rest.

Node ≥ 22, zero runtime dependencies, CommonJS build (`dist/`) with types included.
