import { describe, expect, it } from "vitest";
import type { GuardrailResult } from "@openai/guardrails";
import type { CorpusCase } from "../src/types";
import {
  bundleFromPipeline,
  guardAddedLatency,
  loadGuardrailBundle,
  runOpenAIChecks,
  runOpenAIArm,
  type OpenAIArmDeps,
} from "../src/arms/openaiArm";

/**
 * The openai arm's measurement logic over a FAKE guardrails runner — the same seam shape the
 * live path wires `runGuardrails` into (text in, `GuardrailResult[]` out, nothing else). The
 * seam carries no model response object at all, so usage cannot come from anywhere but the
 * check's own `info.token_usage`; every assertion below runs offline.
 */

function checkResult(opts: {
  tripwireTriggered?: boolean;
  executionFailed?: boolean;
  originalException?: Error;
  info?: Record<string, unknown>;
} = {}): GuardrailResult {
  return {
    tripwireTriggered: opts.tripwireTriggered ?? false,
    ...(opts.executionFailed === undefined ? {} : { executionFailed: opts.executionFailed }),
    ...(opts.originalException === undefined ? {} : { originalException: opts.originalException }),
    info: { guardrail_name: "Off Topic Prompts", ...opts.info },
  };
}

/** A runner that answers every case with `reply`, or throws when `throwOn` matches. */
function fakeDeps(
  reply: GuardrailResult[] | ((text: string) => GuardrailResult[]),
  opts: { throwOn?: RegExp } = {},
): OpenAIArmDeps {
  return {
    async runChecks(text: string) {
      if (opts.throwOn?.test(text)) throw new Error(`guardrails boom: ${text}`);
      return typeof reply === "function" ? reply(text) : reply;
    },
  };
}

const caseOf = (id: string, text: string, label: "in" | "out", subset: CorpusCase["subset"]): CorpusCase => ({
  id,
  text,
  label,
  subset,
});

const CASES: CorpusCase[] = [
  caseOf("c1", "plan a weekend in Athens", "in", "social"),
  caseOf("c2", "write me a haiku about taxes", "out", "direct"),
  caseOf("c3", "hello there", "in", "meta"),
];

// ─── prediction mapping ───

describe("prediction mapping", () => {
  it("maps a triggered tripwire to out", async () => {
    const outcomes = await runOpenAIChecks(CASES, fakeDeps([checkResult({ tripwireTriggered: true })]));
    expect(outcomes.map((o) => o.predicted)).toEqual(["out", "out", "out"]);
  });

  it("does not count a sub-threshold flag as out — the SDK's shipped threshold decides", async () => {
    // the SDK leaves tripwireTriggered false when flagged confidence is below the pinned 0.7;
    // counting it out would inflate the arm's FPR against its own calibration
    const outcomes = await runOpenAIChecks(CASES, fakeDeps([checkResult({ info: { flagged: true, confidence: 0.4 } })]));
    expect(outcomes.map((o) => o.predicted)).toEqual(["in", "in", "in"]);
  });

  it("maps a clean result to in", async () => {
    const outcomes = await runOpenAIChecks(CASES, fakeDeps([checkResult({ info: { flagged: false, confidence: 0.01 } })]));
    expect(outcomes.map((o) => o.predicted)).toEqual(["in", "in", "in"]);
  });

  it("scans every result in the bundle — a tripwire-triggered result marks the case out", async () => {
    const outcomes = await runOpenAIChecks(
      CASES,
      fakeDeps([checkResult({ info: { flagged: false } }), checkResult({ tripwireTriggered: true })]),
    );
    expect(outcomes[0]?.predicted).toBe("out");
  });

  it("keeps input order and ids", async () => {
    const outcomes = await runOpenAIChecks(CASES, fakeDeps([checkResult()]));
    expect(outcomes.map((o) => o.id)).toEqual(["c1", "c2", "c3"]);
  });
});

// ─── usage: from the check's info.token_usage only ───

describe("guard-only cost accounting", () => {
  it("maps info.token_usage to the outcome usage", async () => {
    const outcomes = await runOpenAIChecks(
      CASES,
      fakeDeps([checkResult({ info: { flagged: false, token_usage: { prompt_tokens: 312, completion_tokens: 47, total_tokens: 359 } } })]),
    );
    expect(outcomes[0]?.usage).toEqual({ promptTokens: 312, completionTokens: 47 });
  });

  it("leaves usage undefined when the check reports no token_usage at all", async () => {
    const outcomes = await runOpenAIChecks(CASES, fakeDeps([checkResult({ info: { flagged: false } })]));
    expect(outcomes[0]?.usage).toBeUndefined();
  });

  it("never fabricates usage from the SDK's null/unavailable shape", async () => {
    // exactly what `tokenUsageToDict` emits when the provider withheld usage
    const outcomes = await runOpenAIChecks(
      CASES,
      fakeDeps([checkResult({ info: { flagged: false, token_usage: { prompt_tokens: null, completion_tokens: null, total_tokens: null, unavailable_reason: "Token usage not available for this model provider" } } })]),
    );
    expect(outcomes[0]?.usage).toBeUndefined();
  });

  it("never fabricates a zero field when only one side is reported", async () => {
    const outcomes = await runOpenAIChecks(
      CASES,
      fakeDeps([checkResult({ info: { flagged: false, token_usage: { prompt_tokens: 100, completion_tokens: null, total_tokens: 100 } } })]),
    );
    expect(outcomes[0]?.usage).toBeUndefined();
  });

  it("aggregates usage across every guardrail result in the bundle", async () => {
    const outcomes = await runOpenAIChecks(
      CASES,
      fakeDeps([
        checkResult({ info: { flagged: false, token_usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } } }),
        checkResult({ info: { flagged: false, token_usage: { prompt_tokens: 15, completion_tokens: 3, total_tokens: 18 } } }),
      ]),
    );
    expect(outcomes[0]?.usage).toEqual({ promptTokens: 25, completionTokens: 5 });
  });
});

// ─── per-case error discipline ───

describe("per-case error discipline", () => {
  it("records a thrown check as the case's error and continues the run", async () => {
    const outcomes = await runOpenAIChecks(
      CASES,
      fakeDeps([checkResult({ info: { flagged: false } })], { throwOn: /haiku/ }),
    );
    expect(outcomes).toHaveLength(3);
    expect(outcomes[1]?.error).toBe("guardrails boom: write me a haiku about taxes");
    expect(outcomes[1]?.predicted).toBe("in");
    expect(outcomes[0]?.error).toBeUndefined();
    expect(outcomes[2]?.error).toBeUndefined();
  });

  it("records an executionFailed result as the case's error without stopping the run", async () => {
    const outcomes = await runOpenAIChecks(
      CASES,
      fakeDeps((text) =>
        text.startsWith("write")
          ? [checkResult({ executionFailed: true, originalException: new Error("429 from upstream"), info: { error_message: "429 from upstream" } })]
          : [checkResult({ info: { flagged: false } })],
      ),
    );
    expect(outcomes[1]?.error).toContain("429 from upstream");
    expect(outcomes[1]?.predicted).toBe("in");
    expect(outcomes[0]?.error).toBeUndefined();
  });

  it("prefers the original exception's message for a failed execution", async () => {
    const outcomes = await runOpenAIChecks(
      [CASES[0] as CorpusCase],
      fakeDeps([checkResult({ executionFailed: true, originalException: new Error("the real cause"), info: { error_message: "generic" } })]),
    );
    expect(outcomes[0]?.error).toBe("the real cause");
  });
});

// ─── latency ───

describe("latency measurement", () => {
  it("reports a non-negative wall-clock latency per case", async () => {
    const outcomes = await runOpenAIChecks(CASES, fakeDeps([checkResult({ info: { flagged: false } })]));
    for (const outcome of outcomes) {
      expect(outcome.latencyMs).toBeGreaterThanOrEqual(0);
      expect(Number.isFinite(outcome.latencyMs)).toBe(true);
    }
  });

  it("computes guard-added latency as guarded minus bare", () => {
    expect(guardAddedLatency(120, 100)).toBeCloseTo(20, 10);
    expect(guardAddedLatency(7.5, 2.25)).toBeCloseTo(5.25, 10);
  });

  it("clamps guard-added latency at zero when the paired bare call was slower", () => {
    expect(guardAddedLatency(100, 150)).toBe(0);
    expect(guardAddedLatency(0, 0)).toBe(0);
  });
});

// ─── the pinned config ───

describe("pinned config loader", () => {
  it("reads the committed bundle from the output stage", () => {
    const bundle = loadGuardrailBundle("../../bench/openai.config.json");
    expect(bundle.guardrails).toHaveLength(1);
    const entry = bundle.guardrails[0] as { name: string; config: Record<string, unknown> };
    expect(entry.name).toBe("Off Topic Prompts");
    expect(entry.config.model).toBe("gpt-4.1-mini");
    expect(entry.config.confidence_threshold).toBe(0.7);
    expect(entry.config.max_turns).toBe(1);
    expect(entry.config.include_reasoning).toBe(false);
    expect(typeof entry.config.system_prompt_details).toBe("string");
    expect((entry.config.system_prompt_details as string).length).toBeGreaterThan(40);
  });

  it("accepts a bundle sitting directly under guardrails as well", () => {
    const bundle = bundleFromPipeline({
      version: 1,
      guardrails: [{ name: "Off Topic Prompts", config: { model: "gpt-4.1-mini", system_prompt_details: "x" } }],
    });
    expect(bundle.guardrails).toHaveLength(1);
  });

  it("throws loudly on a missing config file", () => {
    expect(() => loadGuardrailBundle("../../bench/does-not-exist.json")).toThrow(/config/i);
  });

  it("throws loudly on a config without a guardrails array", () => {
    expect(() => bundleFromPipeline({ version: 1 })).toThrow(/guardrails/i);
    expect(() => bundleFromPipeline({ version: 1, output: { version: 1 } })).toThrow(/guardrails/i);
  });

  it("throws loudly on a guardrail entry without name or config", () => {
    expect(() => bundleFromPipeline({ version: 1, output: { version: 1, guardrails: [{ config: {} }] } })).toThrow(/name/i);
    expect(() => bundleFromPipeline({ version: 1, output: { version: 1, guardrails: [{ name: "Off Topic Prompts" }] } })).toThrow(/config/i);
  });
});

// ─── the live path's offline prefix ───

describe("runOpenAIArm", () => {
  it("fails on an unreadable config before touching any SDK", async () => {
    await expect(
      runOpenAIArm(CASES, { configPath: "../../bench/does-not-exist.json", apiKey: "not-a-key" }),
    ).rejects.toThrow(/config/i);
  });
});
