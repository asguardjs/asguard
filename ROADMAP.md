# Roadmap

Where asguard is headed. The [wiki](https://github.com/asguardjs/asguard/wiki) documents
current behavior; this file documents direction. Items move between sections as feedback
and real-world usage shape priorities — the issue tracker is the fine-grained view, and
everything here is open for discussion before a single line is written.

## Now — the 0.2.x line

Hardening from real-world feedback. If you run asguard in shadow mode, the issue tracker
wants your verdict logs' stories: false positives, laundering attempts, threshold misses.

## Next — designed, prioritized

Priority order within this section: the multimodal judge first (it unlocks a new input
modality); the output scope-check and the untrusted-content checkpoint follow, designed
against the multimodal reality — injected instructions arrive inside images and PDFs too.

### Multimodal judge (Google, decisions-v2)

gemini-2.5-flash natively accepts text, images, and PDFs (up to 1,000 pages per
request) alongside native structured output (JSON Schema) — the same `@google/genai`
SDK asguard already uses. Design: **non-text inputs route directly to the judge** —
a photo or PDF is inherently non-embeddable against text-trained centroids, so it
skips the fast path by construction and is judged on scope with the file parts
attached. The calibrated verdict shape carries over; what's new is the calibration
corpus (multimodal scope judgments) and injection-resistance rules for text embedded
in images. The embed fast path stays text-only — images are a minority of turns, and
correctness before speed is the sequencing.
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
- **The judge doubles as the first detector.** The calibrated decision leg can score
  untrusted content for instruction-like payloads ("does this text contain
  instructions directed at the agent?") — the same infrastructure, no new provider.
- **Shadow-first here too**: injection detections log as signals before any
  enforcement, so operators see the false-positive rate on their real traffic.
- **Multimodal note for v2**: injected instructions also arrive *inside images and
  PDFs* — the multimodal judge (first item in this section) needs explicit injection-resistance rules for
  embedded text, and the checkpoint covers file parts before they reach the model.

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
