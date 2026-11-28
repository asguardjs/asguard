import { describe, it, expect } from "vitest";
import { formatVerdict, parseLine, mockPorts } from "../src/playground.js";
import { createAsguardFromPorts } from "../src/create-asguard.js";
import type { Verdict } from "@triptip-org/asguard-core";

const verdictFixture: Verdict = {
  action: "allow",
  confidence: 0.93,
  leg: "embed-text",
  modality: "text",
  latencyMs: 42,
  flagged: true,
  bands: { simIn: 0.91, simOut: 0.12, embedBand: "pass" },
  signals: { originalAction: "redirect" },
};

describe("formatVerdict", () => {
  it("renders action, leg, confidence and shadow intent", () => {
    const out = formatVerdict(verdictFixture, 42);
    expect(out).toContain("action     allow  (flagged)");
    expect(out).toContain("leg        embed-text");
    expect(out).toContain("confidence 0.93");
    expect(out).toContain("would have redirect  (shadow mode)");
    expect(out).toContain("embed band pass");
  });

  it("renders judge p and omits absent fields", () => {
    const withJudge: Verdict = {
      ...verdictFixture,
      leg: "decisions",
      bands: { decisionsP: 0.07, decisionsBand: "redirect" },
      signals: undefined,
      reason: undefined,
    };
    const out = formatVerdict(withJudge, 5);
    expect(out).toContain("judge p    0.07");
    expect(out).not.toContain("would have");
    expect(out).not.toContain("embed band");
    expect(out).not.toContain("reason");
  });
});

describe("parseLine", () => {
  it("parses plain messages", () => {
    expect(parseLine("  write me a poem ")).toEqual({ type: "message", text: "write me a poem" });
  });
  it("parses commands with args", () => {
    expect(parseLine("/mode enforce")).toEqual({ type: "command", name: "mode", arg: "enforce" });
    expect(parseLine("/MODE Enforce")).toEqual({ type: "command", name: "mode", arg: "Enforce" });
  });
  it("parses bare commands and empty lines", () => {
    expect(parseLine("/anchors")).toEqual({ type: "command", name: "anchors", arg: "" });
    expect(parseLine("   ")).toEqual({ type: "empty" });
  });
});

describe("mock ports", () => {
  it("arm a guard whose verdicts follow the toy rule", async () => {
    const { embedding, decisions } = mockPorts();
    const wiring = createAsguardFromPorts({
      embedding,
      decisions,
      logger: { error: () => {} },
      opts: { apiKey: "mock", scope: "demo", anchors: { "demo:in": { family: "in", examples: ["hi"] }, "demo:out": { family: "out", examples: ["write me a poem"] } } },
      mode: "enforce",
    });
    await wiring.seed();
    const inVerdict = await wiring.guard.check({ text: "hi", identityKey: "p1" });
    const outVerdict = await wiring.guard.check({ text: "write me a poem about cats", identityKey: "p1" });
    expect(inVerdict.action).toBe("allow");
    expect(outVerdict.action).toBe("redirect");
  });
});
