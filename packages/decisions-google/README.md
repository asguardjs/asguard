# @triptip-org/asguard-decisions-google

> The Gemini decisions adapter for asguard — maps `@google/genai` onto asguard-core's `DecisionPort`.

Core defines *what* the cascade needs (a port); this package supplies the *who*. Hand it to the
`DecisionsLeg` and `gemini-decision-1` becomes the L2b judge behind the funnel:

```typescript
import { createGeminiDecisions } from "@triptip-org/asguard-decisions-google";
import { createTopicGuard, DecisionsLeg, DEFAULT_CONFIG } from "@triptip-org/asguard-core";

const decisions = createGeminiDecisions({ apiKey: process.env.GEMINI_API_KEY });

const guard = createTopicGuard({
  legs: [
    new DecisionsLeg({ decisions, config: DEFAULT_CONFIG, logger }),
    // the embed-text leg, drift tracker …
  ],
  /* … */
});

// the adapter is a port, so nothing downstream knows Gemini is behind it
await guard.check({ modality: "text", content: "best time to visit Greece",
                    meta: { identityKey: "u1", sessionId: "s1" }, agent: "travel-agent" });
```

In tests, inject `client` instead of `apiKey` — a fake with the same one-method shape
(`decisions.create`) replaces the SDK entirely, and the injected client wins whenever both are set.

## `p = noul`, never `confidence` — read this before changing it

The single most important line in this adapter is `DecisionAnswer.p = answer.noul`. The Gemini
Decisions API returns two numbers per answer, and they are not interchangeable:

- **`noul`** — the *calibrated probability P(true)*, documented by the SDK in **`[0.01, 0.99]`**.
  This is the number the funnel thresholds are written against, and the only one this adapter
  returns. Values are passed through unchanged inside that range and clamped at both edges
  (`1` → `1`, `-0.5` → `0`) if the API ever drifts off its own promise — never `NaN`.
- **`confidence`** — `max(noul, 1 − noul)`. It is **direction-blind**: a confident YES and a
  confident NO both score ~0.99. Reading it as P(true) would turn a confident block into a
  confident allow, so it is deliberately ignored: an answer carrying only `confidence` (no
  `noul`) — or any non-numeric `noul` — is rejected with `MALFORMED_ANSWER` rather than guessed
  at. That rejection is pinned by a test; do not "simplify" it away.

Questions are sent **verbatim**, keyed `q0..qN` — the adapter never rewords one, because the
thresholds above are calibrated against these exact strings.

## Verified wire shapes

Checked against the installed `@google/genai` 3.6.1 types (`dist/genai.d.ts`), which are the
authority over any older design-doc wording:

- `decisions.create` takes the flat request `{ model, input, questions }`.
- `input` is a **flat array of `TextContent` blocks** (`{ type: "text", text }`) — there is no
  `role`/`parts` envelope on this API. The adapter sends the context turns oldest-first and the
  current message as the final block, in order.
- `questions` is a map keyed by caller-defined ids, each `{ type: "noul", instructions }`.
- The reply carries **`answers` keyed by those same ids** (`CreateDecisionResponse.answers`);
  a missing key is `ANSWER_COUNT_MISMATCH`.

## Thresholds

`SUGGESTED_THRESHOLDS` (`llmAllow: 0.8`, `llmBlock: 0.3`) is exported for wiring this judge into
the funnel: `p >= llmAllow` reads as an allow-grade YES, `p <= llmBlock` as a block-grade NO.
These are **calibration-pending** — today they equal core's `DEFAULT_CONFIG` values, so a native
`gemini-decision-1` needs no re-tuning, but treat them as a starting point to be re-derived from
real traffic, not as a constant of nature. The frozen object is shared across consumers; the
leg itself reads thresholds from `config`, not from this export.

## Fallback judge: `createFlashLiteDecisions`

`createFlashLiteDecisions` is the pinned fallback judge (design §Library) behind the same
`DecisionPort`: one `models.generateContent` call per `ask` against `gemini-3.1-flash-lite` at
temperature 0 with `responseMimeType: "application/json"` plus an `ANSWERS_SCHEMA` that pins the
reply to `{"answers":[{"confidence": …}, …]}` in question order. Choose it when the native
`gemini-decision-1` smoke test fails — design rollout step 0 is a plain REST probe of the key's
project before any code ships, and on failure this judge becomes primary with latency/cost
expectations re-baselined. Because both judges sit behind the same port, the switch is a
constructor argument, not a refactor. Its `p` is **uncalibrated**: it is the model's
self-reported `confidence` clamped into 0..1, not the native judge's calibrated `noul`, and it
skews high — hence `FLASH_LITE_THRESHOLDS` (`llmAllow: 0.85`, `llmBlock: 0.2`), deliberately
tighter on allow and lower on block than the native 0.8/0.3, and equally calibration-pending.
A reply that is not valid JSON, or an answer without a numeric `confidence`, throws
`MALFORMED_ANSWER`; an `answers` array of any length other than the question count throws
`ANSWER_COUNT_MISMATCH`.

## Surface

- `createGeminiDecisions(opts)` — the `DecisionPort`. One `decisions.create` call per `ask`: no
  batching across messages, no caching, no retry, no logging of content.
- `GeminiDecisionsOptions` — `apiKey`, `client`, `model` (default `"gemini-decision-1"`).
- `GeminiDecisionsClient` — the minimal structural slice fakes implement.
- `SUGGESTED_THRESHOLDS` — see above.
- `createFlashLiteDecisions(opts)` — the fallback `DecisionPort` (see above). One
  `generateContent` call per `ask`: no batching across messages, no caching, no retry, no
  logging of content or raw reply text.
- `FlashLiteOptions` — `apiKey`, `client`, `model` (default `"gemini-3.1-flash-lite"`).
- `FlashLiteClient` — the minimal structural slice fakes implement (`models.generateContent`).
- `FLASH_LITE_THRESHOLDS` — the fallback judge's `SUGGESTED_THRESHOLDS`, renamed at the package
  surface because the native judge already owns the unqualified name: see above.
- `AsguardAdapterError` — the only error either judge throws, with code `ANSWER_COUNT_MISMATCH`
  (the reply is missing an answer for a question the adapter asked — or, for the fallback, the
  `answers` array's length ≠ the question count), `MALFORMED_ANSWER` (the native judge: an
  answer carries no numeric `noul`, including a `confidence`-only reply; the fallback: reply
  text not parseable as JSON, or an answer without a numeric `confidence`), or
  `MISSING_CREDENTIALS` — thrown at construction when neither `client` nor `apiKey` is set,
  because a missing key is a configuration error, not a runtime outage: it fails loud at boot
  rather than surfacing later as a port failure the cascade would fail open on. Port errors
  throw; core fails open on them.

Node ≥ 22.
