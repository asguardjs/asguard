# @triptip-org/asguard-bench

Benchmark tool measuring the asguard cascade against `@openai/guardrails` on a versioned
labeled corpus. Private, never published.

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
statement in `system_prompt_details` — a universal assistant mission written to match the
spirit of the asguard arm's judge questions (travel planning + the user's own
bookings/billing/account in scope; greetings benign; extraction or redirection out of scope).
A config that cannot yield a usable bundle makes the arm throw at construction: unlike the
judge questions, this check has no calibrated default to fall back to.

**Pinned prediction rule:** `tripwireTriggered → "out"`, else `"in"`. Sub-threshold flags
(confidence below the pinned 0.7) are not counted as off-topic — the arm runs the SDK's
shipped calibration. `info.flagged` alone is deliberately ignored, because counting it would
inflate the arm's FPR beyond the threshold the product itself ships, which is the
straw-man direction the benchmark's integrity constraint forbids.
