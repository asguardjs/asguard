# @asguardjs/asguard-decisions-openai — Judge leg, strict structured output; its `p` is self-reported confidence, not calibrated.

Implements the core's `DecisionPort` — nothing else lives here. This adapter is
the provider-alternative judge: strict structured output, but its `p` is the
model's self-reported confidence — **not calibrated** — so core's
`tauPass`/`tauBlock` thresholds do not transfer to it unchanged.

## Traps

- **Do not treat `p` here as the google judge's `p`.** Comparisons, dashboards,
  and threshold tuning across the two judges are invalid until an OpenAI-side
  calibration pass exists (tracked on the roadmap).
- Abstain is a real verdict: on abstain the cascade resolves to allow (the
  fail-open default), and the abstain path is what shadow mode measures.
- Provider failures surface through the core's fail-open semantics — the
  adapter reports the error, it never decides allow/deny itself.
- `AsguardAdapterError` is the typed error surface; keys arrive via options,
  never `process.env`.

## Tests

`npm test -w @asguardjs/asguard-decisions-openai` — mocked provider, no API
key needed; CI never calls providers. The 100% line-coverage gate applies.
Repo-wide rules: root [AGENTS.md](../../AGENTS.md).
