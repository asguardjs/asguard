# @asguardjs/asguard-decisions-google

> The Gemini decisions adapter for asguard — maps `@google/genai` onto asguard-core's `DecisionPort`.

Core defines *what* the cascade needs (a port); this package supplies the *who*. Hand it to the
`DecisionsLeg` and `gemini-decision-1` becomes the L2b judge behind the funnel:

```typescript
import { createGeminiDecisions } from "@asguardjs/asguard-decisions-google";
import { createTopicGuard, DecisionsLeg, DEFAULT_CONFIG } from "@asguardjs/asguard-core";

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

## Availability check (run this first)

```bash
GEMINI_API_KEY=… node smoke.mjs
```

The Decisions API exists on the **v1alpha/v1beta** surfaces only — the adapter
pins its client to `v1beta` (genai 3.6.1 defaults AIza clients to `v1`, where
`/decisions` 404s with an HTML body). The smoke script proves the model is
reachable for your key before you wire anything; if it fails, wire a different
`DecisionPort` (see `@asguardjs/asguard-decisions-openai`).

For the v2 line, run the same check against `gemini-decision-2`:

```bash
npm run build && GEMINI_API_KEY=… node smoke-v2.mjs
```

It probes the **v2 adapter** directly (`createGeminiDecisionsV2` from `dist`, not the
cascade) with two asks. The **text** probe proves the `v1beta` surface answers for your key at
all; the **image** probe carries a real 1×1 PNG as an `attachments` entry, proving file parts
flow end to end — block built, model reached, a `noul` back. Each probe prints its question and
its answer. A failure is an **access** answer, not an adapter bug: it usually means the key has
no `gemini-decision-2` access, or the Decisions surface is not enabled for the key's project
(the script says so and exits non-zero).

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

## The v2 line (`gemini-decision-2`)

`createGeminiDecisionsV2(opts)` is the second judge line, shipped beside v1 in this package: the
same `DecisionPort` seam, the same error discipline (port errors throw, core fails open), the
same verbatim `q0..qN` questions and the same `p = noul` mapping. It differs in three ways:

- **Default model `gemini-decision-2`**, and the client it builds is pinned to **`v1beta`** —
  the same surface pin v1 needs, because the Decisions API does not exist on `v1`. Override the
  model with `model`; inject `client` instead of `apiKey` in tests (an injected client bypasses
  construction, so it must set the version itself).
- **`SUGGESTED_THRESHOLDS_V2`** (`llmAllow: 0.8`, `llmBlock: 0.3`) is **provisional** — it copies
  v1's values because decision-2 has not been fitted against real traffic, and publishing the
  first re-fit means editing these constants. The fit that derives them is bench's `fitJudge`
  over paired ledger rows, not this adapter. Nothing downstream may treat them as fitted.
- **Multimodal input.** Core's `attachments` become the SDK's file blocks: `DecisionInputBlock`
  is `text | image | document | audio | video` (a core `pdf` rides `document`), and each file
  block carries a required `mime_type` plus exactly one of `data` (base64) or `uri`. The flat
  array keeps v1's order — context turns oldest-first, then the attachments in array order, then
  the message.

Attachment validation runs before any SDK call and throws `MALFORMED_INPUT` on a turn the
adapter cannot vouch for: attachments on a `"text"` turn; a non-text turn without attachments; a
blank `mimeType`; or an attachment whose `kind` does not match the turn's declared modality. A
malformed turn is a consumer bug, so it fails loud here rather than becoming a judge call built
on dropped evidence.

v1 (`createGeminiDecisions`) refuses attachments outright — its wire slice stays text-only.
Refusing is deliberate: dropping a file part would silently judge less evidence than the turn
carried.

Migration path: pair first (`judgeShadowPair` composes this adapter beside a deciding v1 judge
and stores the raw pair — the umbrella requires the explicit `judge: "google-v1"` downgrade for
it, because v2 is that default and a pair beside itself would duplicate the deciding judge),
re-fit the bands from those rows, then drop the twin: v2 is what the umbrella composes anyway.

## Surface

- `createGeminiDecisions(opts)` — the `DecisionPort`. One `decisions.create` call per `ask`: no
  batching across messages, no caching, no retry, no logging of content.
- `GeminiDecisionsOptions` — `apiKey`, `client`, `model` (default `"gemini-decision-1"`).
- `GeminiDecisionsClient` — the minimal structural slice fakes implement.
- `SUGGESTED_THRESHOLDS` — see above.
- `createGeminiDecisionsV2(opts)` — the second `DecisionPort`, one `decisions.create` per `ask`
  under the same rules (no batching, no caching, no retry, no logging of content) — see
  [the v2 line](#the-v2-line-gemini-decision-2).
- `GeminiDecisionsV2Options` — `apiKey`, `client`, `model` (default `"gemini-decision-2"`).
- `GeminiDecisionsV2Client` — v1's client slice widened to the file block kinds.
- `DecisionInputBlock` — the multimodal input blocks the v2 adapter sends.
- `SUGGESTED_THRESHOLDS_V2` — see above.
- `AsguardAdapterError` — the only error the adapter throws, with code `ANSWER_COUNT_MISMATCH`
  (the reply is missing an answer for a question the adapter asked), `MALFORMED_ANSWER` (an
  answer carries no numeric `noul`, including a `confidence`-only reply), `MALFORMED_INPUT`
  (the v2 line was handed a turn it cannot vouch for — see [the v2 line](#the-v2-line-gemini-decision-2)), or
  `MISSING_CREDENTIALS` — thrown at construction when neither `client` nor `apiKey` is set,
  because a missing key is a configuration error, not a runtime outage: it fails loud at boot
  rather than surfacing later as a port failure the cascade would fail open on. Port errors
  throw; core fails open on them.

If `gemini-decision-1` is not enabled for your key, any other `DecisionPort` fills the same
slot — see `@asguardjs/asguard-decisions-openai` for a structured-output judge on a different
provider.

Node ≥ 22.
