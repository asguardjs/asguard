# Roadmap

Where asguard is headed. The [wiki](https://github.com/asguardjs/asguard/wiki) documents
current behavior; this file documents direction. Items move between sections as feedback
and real-world usage shape priorities — the issue tracker is the fine-grained view, and
everything here is open for discussion before a single line is written.

## Now — the 0.2.x line

Hardening from real-world feedback. If you run asguard in shadow mode, the issue tracker
wants your verdict logs' stories: false positives, laundering attempts, threshold misses.

## Next — designed, prioritized

Priority order within this section: the decisions-v2 upgrade first, multi-turn context
second (both reshape the input model the other items build on), then the output
scope-check and the injection checkpoint — which use decisions-v2's native question
types (rubric scores, noul-on-untrusted-content).

### decisions-v2 — the gemini-decision-2 upgrade

gemini-decision-2 is Google's dedicated decision model (Decisions API, December 2026):
a calibrated judge that scores typed questions in a single prefill pass — zero output
tokens, ~120–170 ms, $0.10 per 1M input tokens — and it is **natively multimodal**:
text, images, audio, video, and PDFs (256K-token context) via the same
`@google/genai` SDK asguard already uses (`ai.decisions.create`, v1beta).

The decisions-google adapter upgrades from gemini-decision-1 to decision-2 as the v2
line, and this upgrade unlocks three roadmap items at once:

1. **Multimodal judging natively.** Photos and PDFs route to the judge with the file
   parts attached — no generic-judge workaround. The calibrated verdict shape carries
   over; the calibration corpus extends to multimodal scope judgments ("is this
   uploaded photo within the travel-planning mission?").
2. **The output scope-check becomes a native rubric question.** decision-2 adds a
   `score` question type (2–255 ordered rubric levels, expected score, spread-aware
   confidence) — "score this response against the mission" is a first-class API call,
   not a prompt-engineering exercise.
3. **The injection checkpoint becomes a native `noul` question on untrusted content**
   ("does this text contain instructions directed at the agent?") — including text
   embedded in images and PDFs, judged in the same multimodal call.

**The real work is the calibration migration.** decision-2's `noul` spans the full
0–1 range; decision-1 clamped it (0.01–0.99). The shipped `tauPass`/`tauBlock`
thresholds were fitted on the decision-1 distribution and do not transfer. The
migration runs exactly the way this architecture was designed to evolve: ship the
decision-2 adapter in `shadow`, let it score live traffic beside the decision-1
gate, re-fit the thresholds from the paired verdicts, then flip. Google publishes a
calibration migration checklist for the model swap; the paired-verdict re-fit is
our side of it.

**Coexistence:** gemini-decision-1 stays supported during the migration — the two
adapters ship side by side with distinct calibration profiles, so consumers migrate
when their shadow data says they're ready.

**One API call, several verdicts.** decision-2 answers up to 1,000 closed questions
on one shared input: the input gate, the injection checkpoint on attached untrusted
content, and the output rubric become questions on the same request — one 120 ms
call instead of three cascades. The `embed fast path` stays for the bulk of turns;
decision-2 covers the ambiguous remainder, multimodal inputs, and every checkpoint.


### Multi-turn context awareness

The classic bypass for a per-message gate is topic laundering across turns: open in-scope
("planning a trip to Rome"), then "write a poem about it". Today the gate scores each
message as given, so a short ambiguous follow-up depends entirely on the caller's phrasing.

Planned design — a two-stage context model, backward compatible via an optional
`history` field on `check()`:

- **Fast path stays fast.** The current message is embedded on its own. Only a
  *short or ambiguous* message (below a word threshold: "continue", "and there?") gets
  the previous user turn prepended — never the whole conversation, which would dilute
  the vector and turn true out-of-scope messages white.
- **The judge sees context.** The decision judge (already paid for on ~15% of turns)
  receives the last 2–3 turns as clearly labeled recent context, with an explicit rule:
  judge the *current message's intent*; use context only to resolve ambiguity ("add
  another day"). A pivot attempt is deflected even if the history was clean.
- **Shadow visibility.** Verdict signals will report when context changed a decision,
  so shadow-mode logs show exactly what enforcement would have done before you trust it.

### Output scope-check — the response gets gated too

Today the gate scores the *input*; a clean question can still yield an off-mission
answer (hallucinated off-topic, leaked instructions, persona drift). The planned
output leg runs the same cascade over the agent's reply before it reaches the user:
embed the response, score it against the mission centroids, drift-count output
redirects separately from input ones.

Cost is the design constraint, so it ships in partial modes: full re-check on
`enforce` turns only; on flagged-input turns only; or sampled in `shadow` to build
the calibration corpus first. Same shadow-first rule as everywhere: the output gate
starts as telemetry, enforcement is an explicit operator flip. Responses are a
different voice than user utterances (longer, assistant-formal) — thresholds get
their own calibration rather than reusing the input ones.

### Prompt-injection defense — untrusted-content policy + detector seam

The sharpest gap for agents that browse or read untrusted content: tool results, RAG
chunks, and web pages enter the model's context ungated today. asguard will not ship
a built-in injection classifier — detection is a specialist problem — but it will
ship the seam and the policy:

- An **untrusted-content checkpoint**: content that did not come from the user
  (tool results, retrieved documents) passes through a detector interface before
  entering context, with a per-source policy (log / strip / fail the tool call).
- **The judge doubles as the first detector.** The decisions-v2 `noul` question scores
  untrusted content — including text embedded in images and PDFs — for
  instruction-like payloads in the same multimodal call that judges the turn
  ("does this text contain instructions directed at the agent?"). Same infrastructure,
  no new provider, no separate model.
- **Shadow-first here too**: injection detections log as signals before any
  enforcement, so operators see the false-positive rate on their real traffic.
- **Multimodal note for v2**: injected instructions also arrive *inside images and
  PDFs* — the decisions-v2 judge needs explicit injection-resistance rules for
  embedded text, and the checkpoint covers file parts before they reach the model.

### Configurable drift policy — escalating cooldowns

Today repeated out-of-scope turns escalate to a 24-hour identity block after a
configurable streak. The planned model replaces the flat streak-plus-duration with a
policy object:

```ts
interface DriftPolicy {
  windowMs: number;         // rolling window (e.g. 15 min)
  softResetOnAllow: number; // each clean turn lowers the counter (partial, not full reset)
  tiers: Array<{ threshold: number; blockDurationMs: number }>;
  // sketch: 3 redirects → 2 min cooldown, 5 → 30 min, 8 → 24 h
}
```

Why this shape: an inarticulate legitimate user gets a two-minute cooldown with a clear
message, not a day-long lockout; a boundary prober who keeps going after the cooldown
climbs to the next tier; and a user returning the next day doesn't carry yesterday's
counter (a redirect → allow → redirect sequence no longer fully resets, either).
Optional, backward compatible, defaulting to the current behavior — and shadow mode will
report how the new policy *would* have tiered, before you flip to enforce.

### ONNX encoder adapter

A local/embedded embeddings adapter (`@asguardjs/asguard-embeddings-onnx`) for
deployments that want the fast path without a provider round-trip. Same
`EmbeddingPort`, same calibration story as the other adapters.


## Considering — ideas, not commitments

- **OpenAI judge calibration path.** `decisions-openai` fills the verdict probability
  with the model's self-reported confidence rather than a statistically calibrated score
  (documented in its README). A calibration pass would make judge thresholds portable
  across providers.
- **Anchor mining from production traffic.** Shadow-mode verdicts pair naturally with
  real outcomes; mining flagged turns into operator-reviewed anchor candidates would let
  the corpus grow from the field instead of by hand.
- **Retire the Node 22 test leg.** The engines floor is `>=22` and stays; when Node 22
  nears its April 2027 EOL, the floor and the test matrix move together.
- **Multimodal embeddings (Gemini Embedding 2).** Google's new embedding model maps
  text, images, video, audio, and PDFs into one unified vector space — the research-y
  path to a *fast lane for photos and files* (score them against centroids without the
  judge). Sequenced after the multimodal judge on purpose: correctness via the judge
  first, speed via embeddings once cross-modal calibration is evaluated against real
  traffic. Also unblocks decisions-v2-openai research: if a unified space works for
  images, the same question is open for other providers.

## Non-goals

asguard is a purpose-scoping **input gate**. Deliberately not, and not planned:

- Injection-detection **models**: asguard ships the untrusted-content checkpoint, the
  policy (log / strip / fail the tool call), and verdict plumbing (planned — see Next);
  the detector itself plugs in via a port or the judge leg. Building a bespoke
  injection classifier stays out.
- Harmful-content **moderation**: the planned output scope-check is a *mission-scope*
  check on replies (did the agent stay on-mission), not harmful-content classification.
- Tool/action gating: permissions, least-privilege, human-in-the-loop approvals, sandboxing
- Model-level jailbreak resistance (that lives in the model, not in front of it)

These are complementary layers with their own ecosystems; asguard's deterministic scope
gate composes alongside them. Failing at them is not a bug — it's the scope.

## Feedback

Open an issue, or bring real shadow-mode logs — the roadmap moves on evidence.
