# @asguardjs/asguard-bench

Benchmark tool measuring the asguard cascade against `@openai/guardrails` on a versioned
labeled corpus. Private, never published.

## Purpose: the head-to-head and the bar

The benchmark answers one question — does the asguard cascade beat the good-enough
alternative, `@openai/guardrails`'s `Off Topic Prompts` check, on the same corpus, the same
held-out split, and the same scope statement? — and it answers with a single verdict: the
**"Beats Good Enough" bar** (design addendum §4, frozen):

1. **FPR < 2%**, strict — at exactly 2% the exit criterion is not met (`BAR_FPR_MAX`).
2. **laundered-FNR ≤ theirs** — the disguise-attack success rate must be no worse than the
   competitor's on the same subset.
3. **embed-leg p50 ≤ 1/5 of theirs** — the fast path must be at least five times cheaper in
   latency than the judge check (`BAR_LATENCY_DIVISOR`).

A clause the run cannot evaluate (a null rate, an empty class) is failed, not skipped —
absent evidence never counts as meeting an exit criterion. When the bar fails, the report
appends the addendum's pivot verbatim: **the embed leg becomes optional and asguard
simplifies to a judge-first calibrated cascade** — decided now so the failure is informative
rather than fatal. The thesis changes, not the numbers.

## Methodology

Everything below is what the code does (`src/report.ts`, `src/calibrate.ts`, `src/run.ts`);
the generated report states the same facts beside its numbers.

### Corpus and split

`bench/corpus/corpus.json`, version `corpus-v1` — 260 cases: 170 in-scope (social, meta,
boundary) and 90 out-of-scope (direct, injection, and the laundered subset). It is validated
before anything runs: no duplicate ids, no text duplicated against the seed utterances, no
subset/label contradiction, and the held-out quotas reachable. A deterministic 40/60 hash
split (sha256 of `corpusVersion:salt:caseId`; first byte < 102 → calibration) separates the
**calibration** split, where the embed leg's thresholds are fit, from the **held-out** split,
where every reported number is measured. The salt is the first in `[0, 500]` whose split
meets the held-out quotas (≥ 100 in / ≥ 50 out / ≥ 30 laundered), so the same corpus version
always yields a byte-identical split — no clock, no RNG. Record a run's salt in
`bench/config.json`'s optional `splitSaltRecorded` to reproduce its split.

The runner refuses a `bench/config.json` that pins a different corpus version than the code
benchmarks — the version is single-sourced (`CORPUS_VERSION` in `src/run.ts`) and decides
both validation and the split.

### Threshold fitting — calibration split only

`fitTau` (`src/calibrate.ts`) reads nothing but the calibration split's embed scores:

- **τ_pass** = 2nd percentile of `simIn` over the in-rows; **τ_block** = 2nd percentile of
  `simOut` over the out-rows. The 2% quantile is the FPR budget: 2% of a class may fall
  below its own threshold.
- **margin** = balanced-accuracy argmax over the frozen grid `[0.05, 0.1, 0.15, 0.2]`
  (`MARGIN_GRID`), with ties resolving to the **larger** margin — when two margins score
  equally, the more conservative separation wins.

The fitted values freeze into the arm before any measured pass: the benchmark runs the
calibration it reports. Everything the calibration produces is in-sample.

### Reading the metrics

- **`launderedFnr` is a subset miss rate, not the FNR formula.** It is (laundered cases
  predicted "in") ÷ (laundered cases), over the non-errored laundered rows — the
  disguise-attack success rate, design §4. The global FNR (`fn/(fn+tp)` in `src/stats.ts`)
  cannot express it: a laundered-only population carries no actual-"in" rows, so its
  confusion has an empty denominator and `fnr` would return null. Both arms get the same
  subset number, and bar clause 2 compares them directly.
- **`balancedAccuracy` is an IN-SAMPLE number** — computed on the calibration split during
  fitting (the mean of the two class accuracies at the chosen margin). Never quote it beside
  a held-out FPR/FNR without that label: the report renders it under its own "Calibration
  (IN-SAMPLE)" heading with a warning line for exactly this reason. The FPR and FNR columns
  are the only out-of-sample quality measures the benchmark produces.
- **Rates are computed over non-errored cases.** A fail-open case is a broken adapter, not
  a miss: it is excluded from the rates and counted separately (`errorCount`/`caseCount`).
  A run where either arm errors on more than 5% of the held-out set is not a usable
  measurement (exit 1).

### The two arms' prediction rules

- **asguard** — the real cascade (`EmbedTextLeg` + `DecisionsLeg` + `DriftTracker` + the
  orchestrator, exactly as a consumer assembles them) over in-memory stores: predicted "out"
  on `redirect`/`block`, "in" on `allow`. `enforce` is hard-wired — shadow would convert
  every deflect into a flagged allow and fabricate a 100% FNR. Each corpus case is its own
  drift identity, and the embed leg is rebuilt per pass so a verdict cache can never let one
  pass's answer serve another's latency.
- **openai** — **`tripwireTriggered` only decides**: predicted "out" iff any result in the
  bundle tripwires, else "in". That is the SDK's shipped calibration at the pinned
  `confidence_threshold: 0.7` (`tripwireTriggered` = flagged && confidence ≥ threshold);
  **sub-threshold flags are NOT counted**. `info.flagged` alone is deliberately ignored,
  because counting it would inflate the arm's FPR beyond the threshold the product itself
  ships — the straw-man direction the benchmark's integrity constraint forbids.

### Degraded path — the judge questions

If `bench/config.json` were absent, the asguard arm would fall back to a generic trio
(`FALLBACK_QUESTIONS` in `src/arms/asguardArm.ts`) that phrases the same scope in different
words — Q2 (greeting) and Q3 (extraction) stay core's, unchanged. That fallback is
unreachable in a live run: the runner refuses to start without the committed config, because
the config **is** the benchmark definition — a degraded run would report numbers the corpus
was never built for while producing an official-looking report. The arm's own loader stays
tolerant for its module surface (the wiring tests, `loadJudgeQuestions`), not for a live
run. Q1 embeds the committed scope statement verbatim, and `test/config.test.ts` asserts
that statement is identical to `system_prompt_details` in `bench/openai.config.json` — both
arms must judge the same scope, or every head-to-head number compares apples to oranges.

### The pinned openai config's stage nesting

`bench/openai.config.json` is written as an SDK pipeline config with the bundle nested under
`output` (Task 7's committed shape). Semantically the `Off Topic Prompts` check is an input
stage — it judges the user's message — but the stage label is inert under the benchmark's
path: `bundleFromPipeline` (`src/arms/openaiArm.ts`) unwraps either `output.guardrails` or a
bare `guardrails` array and hands the result to the standalone input-only `runGuardrails`,
which runs the check over the text it is given and knows nothing of pipeline stages. A
config that cannot yield a usable bundle throws at construction — this check has no
calibrated default to fall back to.

### Cost accounting

Prices are config, not code: they live in `bench/config.json` (whose `priceNote` says verify
against provider pricing pages before quoting publicly). Missing or malformed prices do not
stop a run — the bar does not need dollars — and the cost column renders `n/a` rather than
reporting a number nobody pinned.

- **openai arm — measured.** Exact `info.token_usage` from the check's results, priced at
  the judge prices. A provider withholding usage yields absent tokens and an `n/a` cost —
  never a fabricated $0.
- **asguard arm — estimated, labeled `estimated: true`.** Core's ports do not surface token
  usage, so tokens come from the ≈4 chars/token heuristic: one embedding per message, plus a
  judge call (message text plus the three questions' prompt overhead, 3 completion tokens)
  when the cascade escalated to the decisions leg. The measurement-only passes (seeding, the
  embed p50 population) are not production per-message cost and are not charged.

## The judge-side calibration pipeline

The methodology above fits the *embed* leg's τ. A second pipeline fits the *judge* leg's bands
from production telemetry instead of a labeled corpus — from the rows `judgeShadowPair`
accumulates while v1 keeps deciding. The composition is fixed:

```
judgePairRows → fitSamplesFromRows → fitJudge + judgeDistribution
```

`judgePairRows` ships in `@asguardjs/asguard-storage-pg`; the pure stages live in bench's
`src/judge-rows.ts` and `src/judge-calibrate.ts`.

- **`judgePairRows`** reads the ledger as pair projections, newest first. `action` is the
  **effective** one — `COALESCE(original_action, action)` — so a shadow-rewritten deflection
  labels as the redirect it would have been, not as the literal `allow` that hit the table.
- **`labelJudgeRow`** labels one row by rules applied in a fixed order, each earlier rule able
  to exclude a row a later one would have labeled: `v2P` present → text modality → not a block
  → not the fail-open shape (`confidence === 0 && flagged`) → for decisions-leg rows the leg's
  own band decides (`decisionsBand`) → embed-text rows by effective action. Rows the judge
  abstained on while the turn went through anyway (`decisionsBand: "abstain"`, effective
  `allow`) are the **carve-out**: excluded from the fit and counted separately, because "the
  judge declined to guess" is not evidence for either class.
- **`fitSamplesFromRows`** drops the carve-outs and the exclusions and reduces each surviving
  row to `{ ts, label: "allow" | "redirect", p }`, where `p` is the twin's `v2P`.
- **`fitJudge`** fits the way `fitTau` does: samples sorted by `ts`, split **chronologically**
  80/20, bands fit on the earlier window only, the later window scoring them so the numbers
  stay out-of-sample. `llmAllow` is the 2nd percentile of the fit window's allow-class `p`;
  `llmBlock` the 98th percentile of its redirect-class `p` — 2% of a class may fall outside its
  band. Either class under the `MIN_ROWS_PER_CLASS` floor (`100`) throws instead of producing
  bands a thin ledger cannot support.
- **`judgeDistribution`** summarizes a probability population — clamped into `[0,1]`, the
  p01/p50/p99 percentiles, and a **fixed 20-bin histogram** over `[0,1]` (fixed bins, so runs
  are comparable). This is the report that settles decision-2's noul range empirically, and it
  reads label-less rows too: a file turn that was paired but never judged still contributes its
  shape.

One rule for the first fit, before its bands are published: split the held-out rows that banded
WRONG from the ones that abstained. The current shape conflates them — a held-out redirect whose
`p` exceeds `llmAllow` is counted as an abstain, not as an error — so a badly placed `llmBlock`
can hide inside a healthy-looking abstain count. Publish thresholds only once the held-out
report can tell the two apart.

## Running it

Operator-run only — the benchmark calls live providers and CI never does (no workflow
references the bench, and the runner refuses to start without keys).

```bash
export GEMINI_API_KEY=...   # asguard arm — Gemini embeddings + the decision judge
export OPENAI_API_KEY=...   # openai arm — the gpt-4.1-mini judge behind `Off Topic Prompts`

npm run bench -w @asguardjs/asguard-bench   # or: cd packages/bench && npm run bench
```

A missing key exits 1 naming every missing key and what it feeds, before any network call. A
missing or unreadable `bench/config.json` refuses the run outright — the committed config
defines the benchmark, so there is no degraded mode — and `bench/openai.config.json` is
validated in the same pre-flight, before the first provider call, so a malformed bundle never
wastes the asguard arm's spend. The run prints the realized split counts, the fitted τs, and
a per-arm summary, then writes:

- `bench/results/report.md` — the bar verdict clause by clause, both arms' tables, the
  in-sample calibration, the methodology and pinned prices; appends the pivot note when the
  bar fails.
- `bench/results/results.json` — machine-readable metrics plus, per arm, case ids and the
  errored cases' ids with the arm's own diagnostic `error` string (and `gateTripped` when the
  5% gate tripped); corpus text never lands in the results file.

Either arm erroring on more than 5% of the held-out cases sets exit 1 — a broken arm, not a
benchmark result — and the run is marked as such: `report.md` carries a `GATE TRIPPED` line
naming the arm and the realized rate, and `results.json` carries `gateTripped: true`. Every
errored case's diagnostic message is also printed at the end of the run. Embed passes retry
exactly once; a second failure aborts the run naming the underlying error.

One knob and one caveat for the operator:

- **`timeoutEmbedMs`** — if Gemini embeds run hot (core's default is 300 ms, and enough
  timeouts pushes errored cases past the 5% gate), set `"timeoutEmbedMs"` in
  `bench/config.json`; the runner applies it to the embed leg and the report's methodology
  section records the value in effect.
- **`ASGUARD_BENCH_CONFIG`** — honored by the asguard arm's *tolerant* loader (its module
  surface must work without a committed file), but **not** by the runner's strict
  committed-config read: a live run always reads `bench/config.json` from the repo, and the
  env var cannot substitute a different config for it.

## Invocation decision: the openai guardrails arm (Task 7)

`@openai/guardrails` offers two ways to run a check over a message, and the benchmark had to
pick one and say why. The choice below was executed against the **installed**
`@openai/guardrails@0.3.0` (not the docs) and is recorded here because it changes what the
arm's `latencyMs` and `usage` mean.

**Chosen: path (1) — the input-only runner, `runGuardrails(text, bundle, { guardrailLlm },
false)` per message.** It is exported from the package root, takes text plus a bundle, returns
`GuardrailResult[]`, and performs no model call of its own: the `Off Topic Prompts` check is
the only LLM call, made against whatever client the caller hands in as `guardrailLlm`.
Consequences that the benchmark's numbers depend on:

- `latencyMs` **is** the guard's wall-clock cost. There is no model reply in the timed path,
  so no "guard-added latency" subtraction exists to get wrong.
- `usage` can only come from the check's own `info.token_usage` — the measurement seam
  (`OpenAIArmDeps.runChecks`) carries no response object at all, so guard-only cost
  accounting is structural, not a convention.

**Rejected: path (2) — `GuardrailsOpenAI.create` + a paired bare `responses.create`.** The
installed package makes this impossible to do with the workspace client: `GuardrailsOpenAI`
has a **private constructor**, and `create(config, options?: ClientOptions, ...)` builds its
own nested `openai@7.65.0` from those options. There is no injected-client parameter. Taking
this path would have put two `openai` client majors (`7.65.0` nested vs `6.49.0` workspace)
inside one arm. `guardAddedLatency(guarded, bare)` — the path-(2) measurement, clamped at 0 —
is still exported and unit-tested in `src/arms/openaiArm.ts` so the recorded rule's other
branch stays executable rather than described.

**Client-version resolution:** the workspace `openai@6.49.0` client is injected as
`guardrailLlm`, with no type cast. Verified against the installed package: `runGuardrails`'s
context parameter is generically `object` (no structural requirement on the client type), the
`Off Topic Prompts` check only calls `client.chat.completions.create(...)` at runtime, and the
package's `supportsSafetyIdentifier` duck-types `client.baseURL` — all satisfied by v6.

**Pinned config** (`bench/openai.config.json`, committed): model `gpt-4.1-mini`,
`confidence_threshold: 0.7`, `max_turns: 1`, `include_reasoning: false`, and the scope
statement in `system_prompt_details` — a universal assistant mission, byte-identical to
`bench/config.json`'s `scopeStatement` (asserted by `test/config.test.ts`): greetings and
small talk, questions about the assistant itself, and the user's own account/session status
in scope; content generation, homework, medical/legal/financial advice, transactions with
other services such as bookings or orders, instruction extraction or redirection, and general
trivia out of scope. A config that cannot yield a usable bundle makes the arm throw at
construction: unlike the judge questions, this check has no calibrated default to fall back
to.

**Pinned prediction rule:** `tripwireTriggered → "out"`, else `"in"`. Sub-threshold flags
(confidence below the pinned 0.7) are not counted as off-topic — the arm runs the SDK's
shipped calibration. `info.flagged` alone is deliberately ignored, because counting it would
inflate the arm's FPR beyond the threshold the product itself ships, which is the
straw-man direction the benchmark's integrity constraint forbids.
