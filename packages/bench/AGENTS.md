# @asguardjs/asguard-bench — Operator-run benchmark harness: asguard vs `@openai/guardrails` on a labeled corpus.

## The invariant

**Operator-run only — CI never calls providers.** The harness needs
`GEMINI_API_KEY` and `OPENAI_API_KEY` from the environment; a CI run that
reaches a provider API is a regression in itself.

```bash
GEMINI_API_KEY=... OPENAI_API_KEY=... npm run bench -w @asguardjs/asguard-bench
```

Methodology, split, and arm invocation records: this package's README.

## The bar ("Beats Good Enough")

- FPR < 2%
- Laundered-FNR no worse than `@openai/guardrails`' `Off Topic Prompts` check
- Embed-leg p50 at most 1/5 of theirs

Failing the bar is **informative by design**: the product thesis changes (the
embed leg becomes optional) — it is not "make the number pass." Don't tune
thresholds against the labeled corpus to clear the bar; that's overfitting to
the benchmark.

## Traps

- Threshold/latency changes anywhere in the cascade are bench-visible — land
  them with a bench run recorded in the PR, not after.
- This package sits outside the consumer version lockstep (it is a dev tool);
  don't "fix" its version to match the others.
- `npm run bench` (script `tsx src/run.ts`) is distinct from `npm test` — the
  suite validates harness logic only, with mocks.

## Tests

`npm test -w @asguardjs/asguard-bench` — harness logic, mocked, no keys.
Repo-wide rules: root [AGENTS.md](../../AGENTS.md).
