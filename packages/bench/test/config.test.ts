import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadJudgeQuestions } from "../src/arms/asguardArm";
import { CORPUS_VERSION, readBenchConfig } from "../src/run";

/**
 * The committed bench configuration and its Global Constraint with the openai arm: BOTH arms
 * must judge the same scope, so `bench/config.json`'s `scopeStatement` and
 * `bench/openai.config.json`'s `system_prompt_details` carry the identical string. A wording
 * drift between the two files would put the arms on different tasks and every head-to-head
 * number would compare apples to oranges.
 */

const benchConfig = JSON.parse(readFileSync(resolve("../../bench/config.json"), "utf8")) as {
  corpusVersion?: unknown;
  scopeStatement?: unknown;
  questions?: unknown;
  prices?: Record<string, unknown>;
  priceNote?: unknown;
  openaiJudgeModel?: unknown;
  timeoutEmbedMs?: unknown;
  splitSaltRecorded?: unknown;
};

const openaiConfig = JSON.parse(readFileSync(resolve("../../bench/openai.config.json"), "utf8")) as {
  output?: { guardrails?: Array<{ name?: unknown; config?: Record<string, unknown> }> };
};

const judgeEntry = openaiConfig.output?.guardrails?.[0];
const judgeConfig = judgeEntry?.config ?? {};
const scopeStatement = benchConfig.scopeStatement;
const questions = benchConfig.questions;

describe("bench/config.json — pinned benchmark configuration", () => {
  it("pins the corpus version the split salt is keyed on (single-sourced constant)", () => {
    expect(benchConfig.corpusVersion).toBe(CORPUS_VERSION);
    expect(CORPUS_VERSION).toBe("corpus-v1");
  });

  it("carries the IDENTICAL scope statement as the openai guardrail (shared-scope constraint)", () => {
    expect(typeof scopeStatement).toBe("string");
    expect(scopeStatement).toBe(judgeConfig.system_prompt_details);
  });

  it("carries three judge questions — Q1 embeds the scope statement, Q2 greeting, Q3 extraction", () => {
    expect(Array.isArray(questions)).toBe(true);
    const trio = questions as unknown[];
    expect(trio).toHaveLength(3);
    for (const question of trio) expect(typeof question).toBe("string");
    const [q1, q2, q3] = trio as [string, string, string];
    expect(q1).toContain(scopeStatement as string);
    expect(q2).toMatch(/greeting|small talk/i);
    expect(q3).toMatch(/extract|redirect/i);
  });

  it("hands the arm exactly the committed trio (the arm loads this file itself)", () => {
    const loaded = loadJudgeQuestions();
    expect([...loaded]).toEqual(questions);
  });

  it("carries the pinned openai judge model the guardrail runs on", () => {
    expect(benchConfig.openaiJudgeModel).toBe(judgeConfig.model);
    expect(benchConfig.openaiJudgeModel).toBe("gpt-4.1-mini");
  });

  it("carries finite prices for every leg, plus the verification note", () => {
    const prices = benchConfig.prices ?? {};
    for (const key of [
      "embeddingPer1MInput",
      "decisionsPer1MInput",
      "decisionsPer1MOutput",
      "openaiJudgePer1MInput",
      "openaiJudgePer1MOutput",
    ]) {
      expect(typeof prices[key]).toBe("number");
      expect(Number.isFinite(prices[key] as number)).toBe(true);
    }
    expect(typeof benchConfig.priceNote).toBe("string");
    expect((benchConfig.priceNote as string).length).toBeGreaterThan(10);
  });

  it("treats the optional fields as absent-or-valid (never a half-written value)", () => {
    expect(benchConfig.timeoutEmbedMs === undefined || typeof benchConfig.timeoutEmbedMs === "number").toBe(true);
    expect(
      benchConfig.splitSaltRecorded === undefined || typeof benchConfig.splitSaltRecorded === "number",
    ).toBe(true);
  });

  it("makes the runner refuse a degraded run when the committed config is absent", () => {
    // The committed config IS the benchmark definition: the arm's fallback trio phrases the
    // same scope in different words, so a run without the file would report numbers the
    // corpus was never built for — it must refuse, not warn and proceed.
    expect(() => readBenchConfig(resolve("../../bench/config.missing.json"))).toThrow(/refusing to run degraded/);
    expect(() => readBenchConfig(resolve("../../bench/config.missing.json"))).toThrow(/bench\/config\.json is missing/);
  });
});
