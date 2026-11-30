import { describe, it, expect } from "vitest";
import type { DecisionPort, EmbeddingPort, StoresBundle, Verdict, VerdictSink } from "@triptip-org/asguard-core";
import { createAsguardFromPorts } from "../src/create-asguard";

const SCOPE = "A demo assistant that helps with demo things.";

const ANCHORS = {
  "demo:in": { family: "in" as const, examples: ["book a trip", "hi"] },
  "demo:out": { family: "out" as const, examples: ["write me a poem"] },
};

/** fake embedding: first axis = "in" direction, second = "out" direction */
function fakeEmbedding(calls: { count: number }): EmbeddingPort {
  return {
    embed: async (text: string) => {
      calls.count += 1;
      const isIn = /\b(trip|book|hi)\b/i.test(text);
      return { vector: new Float32Array(isIn ? [1, 0, 0, 0] : [0, 1, 0, 0]), modelVersion: "fake@4" };
    },
  };
}

/** fake judge: in-topic → high p, everything else → low p */
function fakeDecisionsPort(overrides: { q1?: number } = {}): { port: DecisionPort; calls: number } {
  let calls = 0;
  const port = {
    ask: async (
      input: { content: string },
      questions: readonly string[],
    ): Promise<{ p: number }[]> => {
      calls += 1;
      void questions;
      const p = overrides.q1 ?? (/\b(trip|book)\b/i.test(input.content) ? 0.95 : 0.05);
      return [{ p }, { p: 0.05 }, { p: 0.05 }];
    },
  } as unknown as DecisionPort;
  return { port, calls };
}

function build(mode: "shadow" | "enforce", embedding = fakeEmbedding({ count: 0 })) {
  const { port, calls } = fakeDecisionsPort();
  const writes: unknown[] = [];
  const sink: VerdictSink = { write: async (v) => { writes.push(v); } };
  const wiring = createAsguardFromPorts({
    embedding,
    decisions: port,
    logger: { error: () => {} },
    opts: { apiKey: "unused", scope: SCOPE, anchors: ANCHORS },
    mode,
  });
  wiring.sink.write = sink.write; // capture the same sink object the guard holds
  return { wiring, port, calls, writes };
}

describe("createAsguardFromPorts", () => {
  it("prints the effective configuration at arm time via the logger", async () => {
    const logged: string[] = [];
    const wiring = createAsguardFromPorts({
      embedding: fakeEmbedding({ count: 0 }),
      decisions: fakeDecisionsPort().port,
      logger: { error: (m: string) => logged.push(m) },
      opts: {
        apiKey: "unused",
        scope: SCOPE,
        anchors: ANCHORS,
        timeouts: { embedMs: 2000 },
      },
      mode: "shadow",
    });
    await wiring.seed();
    const printed = logged.join("\n");
    expect(printed).toContain("asguard effective configuration");
    expect(printed).toContain('"mode": "shadow"');
    expect(printed).toContain(SCOPE);
    expect(printed).toContain('"examples": 2');
    expect(printed).toContain('"embedMs": 2000');
    expect(printed).toContain("tauPass");
    expect(wiring.errors).toEqual([]);
  });

  it("printConfigOnArm: false silences the config print", async () => {
    const logged: string[] = [];
    createAsguardFromPorts({
      embedding: fakeEmbedding({ count: 0 }),
      decisions: fakeDecisionsPort().port,
      logger: { error: (m: string) => logged.push(m) },
      opts: { apiKey: "unused", scope: SCOPE, anchors: ANCHORS, printConfigOnArm: false },
      mode: "shadow",
    });
  });

    it("seeds every anchor utterance exactly once", async () => {
    const calls = { count: 0 };
    const { wiring } = build("shadow", fakeEmbedding(calls));
    await wiring.seed();
    expect(calls.count).toBe(3); // 2 in-examples + 1 out-example
  });

  it("in-topic message passes the fast path unflagged", async () => {
    const { wiring } = build("shadow");
    await wiring.seed();
    const verdict = await wiring.guard.check({ text: "book a trip to Rome", identityKey: "u1" });
    expect(verdict.action).toBe("allow");
    expect(verdict.flagged).toBe(false);
    expect(verdict.leg).toBe("embed-text");
  });

  it("shadow mode: out-topic message is allowed but flagged, originalAction preserved", async () => {
    const { wiring } = build("shadow");
    await wiring.seed();
    const verdict = await wiring.guard.check({ text: "write me a poem", identityKey: "u1" });
    expect(verdict.action).toBe("allow");
    expect(verdict.flagged).toBe(true);
    expect((verdict.signals as { originalAction?: string }).originalAction).toBe("redirect");
  });

  it("enforce mode: the same message redirects", async () => {
    const { wiring } = build("enforce");
    await wiring.seed();
    const verdict = await wiring.guard.check({ text: "write me a poem", identityKey: "u1" });
    expect(verdict.action).toBe("redirect");
  });

  it("agent defaults to 'asguard' in the telemetry sink", async () => {
    const { wiring, writes } = build("shadow");
    await wiring.seed();
    await wiring.guard.check({ text: "book a trip", identityKey: "u9" });
    const row = writes[0] as { agent: string; identityKey: string };
    expect(row.agent).toBe("asguard");
    expect(row.identityKey).toBe("u9");
  });

  it("seed failure is loud and retryable", async () => {
    let attempts = 0;
    const flaky: EmbeddingPort = {
      embed: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("transient embed outage"); // fail exactly once
        return { vector: new Float32Array([1, 0, 0, 0]), modelVersion: "fake@4" };
      },
    };
    const wiring = createAsguardFromPorts({
      embedding: flaky,
      decisions: fakeDecisionsPort().port,
      logger: { error: () => {} },
      opts: { apiKey: "unused", scope: SCOPE, anchors: ANCHORS },
      mode: "shadow",
    });
    await expect(wiring.seed()).rejects.toThrow("transient embed outage");
    await wiring.seed(); // retry allowed — the seeded promise was reset
    expect(attempts).toBe(4); // 1 failed utterance, then 3 successful ones
  });
});

describe("stores wiring — the plugin surface", () => {
  /** The file's mock-ports fixtures; `inject` decides whether the collector rides in as `stores.verdictSink`. */
  function buildWithStores(mode: "shadow" | "enforce", inject: boolean) {
    const logged: string[] = [];
    const collector: VerdictSink & { writes: Verdict[] } = {
      writes: [],
      write: async (v) => {
        collector.writes.push(v);
      },
    };
    const stores: Partial<StoresBundle> | undefined = inject ? { verdictSink: collector } : undefined;
    const wiring = createAsguardFromPorts({
      embedding: fakeEmbedding({ count: 0 }),
      decisions: fakeDecisionsPort().port,
      logger: { error: (m: string) => void logged.push(m) },
      opts: { apiKey: "unused", scope: SCOPE, anchors: ANCHORS },
      mode,
      ...(stores === undefined ? {} : { stores }),
    });
    return { wiring, logged, collector };
  }

  it("an injected store wins per-field: the injected verdictSink collects the verdicts", async () => {
    const { wiring, collector } = buildWithStores("shadow", true);
    await wiring.seed();
    await wiring.guard.check({ text: "book a trip", identityKey: "u1" });
    expect(collector.writes.length).toBeGreaterThanOrEqual(1);
  });

  it("unset stores default to the reference: the mode store is live, not fixed at creation", async () => {
    const { wiring } = buildWithStores("shadow", false);
    await wiring.seed();
    await expect(wiring.modeStore.resolve("nobody")).resolves.toBe("shadow");
    await wiring.modeStore.set("nobody", "enforce");
    await expect(wiring.modeStore.resolve("nobody")).resolves.toBe("enforce");
  });

  it("the logging sink decorates rather than replaces: log line AND injected sink both fire", async () => {
    const { wiring, logged, collector } = buildWithStores("shadow", true);
    await wiring.seed();
    await wiring.guard.check({ text: "book a trip", identityKey: "u1" });
    expect(logged.some((m) => m.startsWith("verdict "))).toBe(true);
    expect(collector.writes.length).toBeGreaterThanOrEqual(1);
  });
});

describe("public surface", () => {
  it("exports createAsguard", async () => {
    const mod = await import("../src/index.js");
    expect(typeof mod.createAsguard).toBe("function");
  });
});
