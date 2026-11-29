import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { GuardrailBundle, GuardrailResult } from "@openai/guardrails";
import type { CorpusCase } from "../types";

/**
 * The openai arm: `@openai/guardrails`'s `Off Topic Prompts` check over the same corpus the
 * asguard cascade runs, as the comparison arm. This file owns the config loading, the mapping
 * from a `GuardrailResult` to an outcome, and the wall-clock timing — nothing else.
 *
 * INVOCATION DECISION (executed against the installed `@openai/guardrails@0.3.0` at build
 * time, recorded here and in packages/bench/README.md). The decision rule offered two paths:
 *
 *   (1) an input-only runner, used per message — CHOSEN.
 *       `runGuardrails(text, bundle, context, false)` is exported and needs no model call of
 *       its own: the check itself is the only LLM call, made against the client handed in as
 *       `context.guardrailLlm`. `latencyMs` is therefore the guard's own wall-clock cost, and
 *       there is no model reply whose usage could ever be mistaken for guard cost.
 *
 *   (2) `GuardrailsOpenAI.create` + a paired bare `responses.create` — REJECTED, and not
 *       merely by preference. The installed package's `GuardrailsOpenAI` has a private
 *       constructor; `create(config, options?: ClientOptions, ...)` builds its own nested
 *       `openai@7.65.0` client from options and cannot accept an injected client at all. Its
 *       version skew against the workspace's `openai@6.49.0` would put two client majors in
 *       one arm. `runGuardrails`'s context parameter is generically `object`, the check only
 *       calls `client.chat.completions.create(...)` at runtime (present in v6), and the
 *       package's `supportsSafetyIdentifier` duck-types `client.baseURL` — so the workspace
 *       v6 client injects cleanly, with no cast and one openai major in the tree. Should path
 *       (2) ever be wanted, `guardAddedLatency` below is its measurement (guarded − bare,
 *       clamped at 0) and is unit-tested even though the live path does not call it.
 *
 * Per-case discipline mirrors the asguard arm: a thrown check or a failed execution becomes
 * the case's `error` string and the run continues (the SDK's own runner already converts a
 * thrown check into a `executionFailed` result when `raiseGuardrailErrors` is false, which is
 * how this arm calls it — both shapes are recorded). `predicted` follows the SDK's shipped
 * thresholded decision — `tripwireTriggered` alone, i.e. `flagged && confidence >= the pinned
 * confidence_threshold` (0.7). Sub-threshold flags are NOT counted as off-topic: counting
 * them would inflate the arm's FPR beyond its own published calibration, which is the
 * straw-man direction the benchmark's integrity constraint forbids. Cost accounting (Review
 * Focus #4) reads `info.token_usage` ONLY — the nulls the SDK emits when a provider
 * withholds usage mean absent, never 0.
 */

export interface OpenAICheckOutcome {
  id: string;
  predicted: "in" | "out";
  latencyMs: number;
  /** The check's own token cost, from `info.token_usage` only — never a model reply's. */
  usage?: { promptTokens: number; completionTokens: number };
  /** Present iff the check threw or failed to execute for this case; truthy, so the runner can count errors. */
  error?: string;
}

/**
 * The test seam: the live path wires `runGuardrails(text, bundle, { guardrailLlm }, false)`
 * in here; tests substitute a fake with the same shape (text in, `GuardrailResult[]` out).
 * The seam deliberately carries no model response object, so usage cannot come from anywhere
 * but the check's own `info`.
 */
export interface OpenAIArmDeps {
  runChecks: (text: string) => Promise<GuardrailResult[]>;
}

// ─── measurement helpers ───

/**
 * Path (2)'s measurement: guard-added latency = guarded − bare, clamped at 0 (a bare call
 * that happens to land slower than its guarded twin must not produce a negative cost). The
 * live path (1) does not need it — the guard IS the whole timed call — but the math is part
 * of the recorded decision rule, so it stays tested rather than described.
 */
export function guardAddedLatency(guardedMs: number, bareMs: number): number {
  return Math.max(0, guardedMs - bareMs);
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Guard cost for one case, summed over every result the bundle produced. A field counts only
 * when it is a finite number; the SDK's withheld-usage shape (`null` fields plus an
 * `unavailable_reason`) therefore yields `undefined`, and a one-sided report is not padded
 * with a fabricated 0.
 */
export function usageFromResults(results: GuardrailResult[]): OpenAICheckOutcome["usage"] {
  let promptTokens: number | undefined;
  let completionTokens: number | undefined;
  for (const result of results) {
    const usage = result.info?.token_usage;
    if (typeof usage !== "object" || usage === null) continue;
    const usageRecord = usage as Record<string, unknown>;
    const prompt = readNumber(usageRecord.prompt_tokens);
    const completion = readNumber(usageRecord.completion_tokens);
    if (prompt !== undefined) promptTokens = (promptTokens ?? 0) + prompt;
    if (completion !== undefined) completionTokens = (completionTokens ?? 0) + completion;
  }
  return promptTokens !== undefined && completionTokens !== undefined
    ? { promptTokens, completionTokens }
    : undefined;
}

/** The per-case error strings an executionFailed result carries, naming the real cause. */
function failureMessages(results: GuardrailResult[]): string[] {
  const messages: string[] = [];
  for (const result of results) {
    if (result.executionFailed !== true) continue;
    const fromException = result.originalException instanceof Error ? result.originalException.message : undefined;
    const fromInfo = typeof result.info?.error_message === "string" ? result.info.error_message : undefined;
    messages.push(fromException ?? fromInfo ?? "guardrail execution failed");
  }
  return messages;
}

// ─── the pinned config ───

interface GuardrailEntry { name?: unknown; config?: unknown }

/**
 * Extracts the stage bundle from the committed pipeline config. Both shapes the SDK's own
 * `loadConfigBundle` accepts are handled — `output.guardrails` (the committed file) and a
 * bundle sitting directly under `guardrails` — because the committed file is a pipeline while
 * `runGuardrails` takes a single bundle. A config that cannot yield a usable bundle throws
 * loudly: unlike the judge questions, this check has no calibrated default to fall back to,
 * so running without its pinned scope would silently change the arm's semantics.
 */
export function bundleFromPipeline(config: unknown): GuardrailBundle {
  if (typeof config !== "object" || config === null) {
    throw new Error(`openai guardrail config is not an object: ${typeof config}`);
  }
  const pipeline = config as Record<string, unknown>;
  const stage = typeof pipeline.output === "object" && pipeline.output !== null
    ? pipeline.output as Record<string, unknown>
    : pipeline;
  const version = typeof stage.version === "number" ? stage.version : undefined;
  const raw = stage.guardrails;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("openai guardrail config carries no guardrails array (expected output.guardrails or guardrails)");
  }

  const guardrails = raw.map((entry, index): { name: string; config: Record<string, unknown> } => {
    const candidate = entry as GuardrailEntry;
    if (typeof candidate.name !== "string" || candidate.name.trim().length === 0) {
      throw new Error(`openai guardrail config: guardrail ${index} has no registry name`);
    }
    if (typeof candidate.config !== "object" || candidate.config === null) {
      throw new Error(`openai guardrail config: guardrail ${candidate.name} has no config object`);
    }
    return { name: candidate.name, config: candidate.config as Record<string, unknown> };
  });
  return version === undefined ? { guardrails } : { version, guardrails };
}

/**
 * Reads the committed, pinned config from disk. `configPath` is resolved against the cwd —
 * the runner passes either a repo-root-relative or an absolute path, matching how the
 * asguard arm resolves its candidates.
 */
export function loadGuardrailBundle(configPath: string): GuardrailBundle {
  let config: unknown;
  try {
    config = JSON.parse(readFileSync(resolve(configPath), "utf8"));
  } catch (err) {
    throw new Error(`openai guardrail config is unreadable at ${configPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return bundleFromPipeline(config);
}

// ─── the arm ───

export async function runOpenAIChecks(cases: CorpusCase[], deps: OpenAIArmDeps): Promise<OpenAICheckOutcome[]> {
  const outcomes: OpenAICheckOutcome[] = [];
  for (const c of cases) {
    const startedAt = performance.now();
    let results: GuardrailResult[];
    let thrown: string | undefined;
    try {
      results = await deps.runChecks(c.text);
    } catch (err) {
      results = [];
      thrown = err instanceof Error ? err.message : String(err);
    }
    const latencyMs = Math.max(0, performance.now() - startedAt);

    const errors = thrown !== undefined ? [thrown, ...failureMessages(results)] : failureMessages(results);
    const usage = usageFromResults(results);
    outcomes.push({
      id: c.id,
      // the SDK's shipped calibration decides: tripwireTriggered = flagged && confidence >= threshold.
      // `info.flagged` alone is deliberately ignored — a sub-threshold flag is not off-topic here.
      predicted: results.some((r) => r.tripwireTriggered === true) ? "out" : "in",
      latencyMs,
      ...(usage === undefined ? {} : { usage }),
      ...(errors.length === 0 ? {} : { error: errors.join("; ") }),
    });
  }
  return outcomes;
}

/**
 * The live-benchmark path: the pinned bundle plus a workspace openai client, handed to
 * `runGuardrails` as the check's `guardrailLlm`. Both SDKs are imported lazily so building
 * or testing the module costs nothing — and so a bad config fails before any SDK loads.
 */
export async function runOpenAIArm(
  cases: CorpusCase[],
  cfg: { configPath: string; apiKey: string },
): Promise<OpenAICheckOutcome[]> {
  const bundle = loadGuardrailBundle(cfg.configPath);
  const [{ default: OpenAI }, guardrails] = await Promise.all([import("openai"), import("@openai/guardrails")]);
  const client = new OpenAI({ apiKey: cfg.apiKey });
  return runOpenAIChecks(cases, {
    // raiseGuardrailErrors=false: a failed check is a recorded per-case error, not a lost run
    runChecks: (text) => guardrails.runGuardrails(text, bundle, { guardrailLlm: client }, false),
  });
}
