# @triptip-org/asguard-decisions-openai

> The OpenAI decisions adapter for asguard — maps the `openai` SDK onto asguard-core's `DecisionPort`.

Core defines *what* the cascade needs (a port); this package supplies the *who*. Hand it to the
`DecisionsLeg` and a structured-output chat completion becomes the L2b judge behind the funnel:

```typescript
import { createOpenAIDecisions } from "@triptip-org/asguard-decisions-openai";
import { createTopicGuard, DecisionsLeg, DEFAULT_CONFIG } from "@triptip-org/asguard-core";

const decisions = createOpenAIDecisions({ apiKey: process.env.OPENAI_API_KEY });

const guard = createTopicGuard({
  legs: [
    new DecisionsLeg({ decisions, config: DEFAULT_CONFIG, logger }),
    // the embed-text leg, drift tracker …
  ],
  /* … */
});

// the adapter is a port, so nothing downstream knows OpenAI is behind it
await guard.check({ modality: "text", content: "best time to visit Greece",
                    meta: { identityKey: "u1", sessionId: "s1" }, agent: "travel-agent" });
```

In tests, inject `client` instead of `apiKey` — a fake with the same one-method shape
(`chat.completions.create`) replaces the SDK entirely, and the injected client wins whenever
both are set. When only `apiKey` is set, the SDK is constructed lazily on first `ask` and via
dynamic `import()` (this package is CommonJS; the SDK ships ESM types), at most once per
factory.

## What one `ask` sends

One `chat.completions.create` call per `ask` — no batching across messages, no caching, no
retry, no logging of content or raw reply text:

- **system message** — the classifier instructions: answer each numbered yes/no question about
  the LAST message, earlier messages are context only, Q1 is topical scope, the rest intent.
- **user message** — the per-`ask` body: the context turns oldest-first (or `(none)`), the
  current message last, and the questions **verbatim** and numbered (`1.` … `N.`). The adapter
  never rewords a question, because the thresholds are calibrated against these exact strings.
- **`response_format`** — strict `json_schema` named `asguard_answers`, pinning the reply to
  `{"answers":[{"confidence": …}, …]}` in question order (`strict: true`,
  `additionalProperties: false` at every level). Strictness is the whole reason the fallback
  validation ladder below stays sufficient: the shape never has to be parsed out of prose.

Default `model` is `"gpt-4.1-mini"`; `model` in the options overrides it.

## `p = confidence`, which is uncalibrated — read this before trusting it

The single most important line in this adapter is `DecisionAnswer.p = answer.confidence` — the
model grading its **own** certainty. That is a different animal from the native
`gemini-decision-1` judge's calibrated `noul` (P(true)):

- It **skews high**: models rarely report low confidence, so the raw number is not comparable
  to a calibrated probability and the funnel's default 0.8/0.3 cut would let through more than
  it should.
- It is **direction-uncalibrated**: no P(true) guarantee, only self-report.
- The adapter clamps it into 0..1 and passes it through otherwise untouched — `1.4` → `1`,
  `-0.5` → `0`, never `NaN`.

Hence `SUGGESTED_THRESHOLDS` (`llmAllow: 0.85`, `llmBlock: 0.2`), deliberately tighter on allow
and lower on block than the native judge's 0.8/0.3 — and still **calibration-pending**: treat
them as a starting point to be re-derived from real traffic, not as a constant of nature. The
frozen object is shared across consumers; the leg itself reads thresholds from `config`, not
from this export.

## Error ladder

`AsguardAdapterError` is the only error the adapter throws. `p >= llmAllow` / `p <= llmBlock`
are wiring concerns, but the reply validation is this package's:

- `MALFORMED_ANSWER` — the reply carried no `choices[0].message.content` — absent, or `null`
  (what a refusal or content-filter reply arrives as; an empty `choices` array lands in the
  same rung) —, the content was not parseable as JSON, or an answer arrived without a
  numeric `confidence`.
- `ANSWER_COUNT_MISMATCH` — the `answers` array's length ≠ the question count. Too many
  answers misalign the question order just as badly as too few, so both directions throw.
- `MISSING_CREDENTIALS` — thrown at **construction**, when neither `client` nor `apiKey` is
  set: a missing key is a configuration error, not a runtime outage, so it fails loud at boot
  rather than surfacing later as a port failure the cascade would fail open on.

Port errors throw; core fails open on them.

## Verified wire shapes

Checked against the installed `openai` 6.49.0 types (`resources/chat/completions/completions.d.ts`,
`resources/shared.d.ts`), which are the authority over any older design-doc wording:

- `response_format` takes `ResponseFormatJSONSchema`: `{ type: "json_schema", json_schema: {
  name, schema?, strict? } }`. The adapter's client slice promises the narrower
  `{ name, strict: boolean, schema: object }` it actually sends — the real client satisfies it.
  The `ANSWERS_SCHEMA` body also already meets strict mode's all-properties-in-`required` rule,
  so nothing was added for OpenAI.
- The reply's `choices` is typed **present** with `message.content: string | null`; the slice
  reads `choices` and `message` as optional and pins `content` to `string`, so an absent or
  `null` content reaches the adapter as the same runtime gap — the `MALFORMED_ANSWER` rung
  above is what makes that safe (null is caught by the same `== null` check, before
  `JSON.parse(null)` could read as an empty `answers` array).

## Surface

- `createOpenAIDecisions(opts)` — the `DecisionPort`. One `create` call per `ask` (see above).
- `OpenAIDecisionsOptions` — `apiKey`, `client`, `model` (default `"gpt-4.1-mini"`).
- `OpenAIDecisionsClient` — the minimal structural slice fakes implement
  (`chat.completions.create`).
- `SUGGESTED_THRESHOLDS` — `llmAllow: 0.85`, `llmBlock: 0.2`; see the uncalibrated-`p` note
  above.
- `AsguardAdapterError` — the only error the adapter throws; see the error ladder.

The validation ladder is the flash-lite judge's (`@triptip-org/asguard-decisions-google`), line
for line, on a different wire shape — a deliberate ~30-line duplication across the two
decisions packages so each ships standalone; consolidating it is noted for a later plan.

Node ≥ 22.
