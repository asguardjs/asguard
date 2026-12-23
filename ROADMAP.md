# Roadmap

Where asguard is headed. The [wiki](https://github.com/asguardjs/asguard/wiki) documents
current behavior; this file documents direction. Items move between sections as feedback
and real-world usage shape priorities — the issue tracker is the fine-grained view, and
everything here is open for discussion before a single line is written.

## Now — the 0.2.x line

Hardening from real-world feedback. If you run asguard in shadow mode, the issue tracker
wants your verdict logs' stories: false positives, laundering attempts, threshold misses.

## Next — designed, prioritized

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

## Non-goals

asguard is a purpose-scoping **input gate**. Deliberately not, and not planned:

- Prompt-injection defense inside tool/RAG outputs (untrusted-content handling)
- Output filtering or content moderation
- Tool/action gating: permissions, least-privilege, human-in-the-loop approvals, sandboxing
- Model-level jailbreak resistance (that lives in the model, not in front of it)

These are complementary layers with their own ecosystems; asguard's deterministic scope
gate composes alongside them. Failing at them is not a bug — it's the scope.

## Feedback

Open an issue, or bring real shadow-mode logs — the roadmap moves on evidence.
