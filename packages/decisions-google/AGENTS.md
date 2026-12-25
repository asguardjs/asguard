# @asguardjs/asguard-decisions-google — Judge leg over `gemini-decision-1`, calibrated.

Implements the core's `DecisionPort` — nothing else lives here. The judge runs
on the ambiguous slice (~15% of turns), so its contract is calibrated yes/no
answers: `p` is a statistically calibrated probability, and the
`tauPass`/`tauBlock` thresholds in core are fitted to this distribution.

## Traps

- **Calibration is load-bearing.** A threshold change in core presumes this
  judge's score distribution; changing prompts, output parsing, or the model
  invalidates it. Recalibration rides the bench, not a one-off spot check.
- Abstain is a real verdict: on abstain the cascade resolves to allow (the
  fail-open default), and the abstain path is what shadow mode measures.
- Provider failures surface through the core's fail-open semantics — the
  adapter reports the error, it never decides allow/deny itself.
- `AsguardAdapterError` is the typed error surface; keys arrive via options,
  never `process.env`.

## Tests

`npm test -w @asguardjs/asguard-decisions-google` — mocked provider, no API
key needed; CI never calls providers. The 100% line-coverage gate applies.
Repo-wide rules: root [AGENTS.md](../../AGENTS.md).
