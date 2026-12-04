import { describe, it, expect, vi } from "vitest";
import {
  installSink,
  scriptLang,
  resolveAssistantBehavior,
  assistantSystemInstruction,
  formatVerdict,
  parseLine,
  driftProjection,
  summarizeSession,
  explainVerdict,
  loadAnchorsFile,
  importConfigFile,
  isDirectRun,
  mockPorts,
  resolvePgUrl,
  describePgUrl,
  envTimeouts,
  formatStorageLine,
  openPgStores,
  pgReason,
  modeFlip,
  buildWiring,
  type SessionState,
} from "../src/playground.js";
import { createAsguardFromPorts, type AsguardGuard } from "../src/create-asguard.js";
import { writeFileSync, mkdtempSync, rmSync, symlinkSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createMemoryStores,
  type EmbeddingPort,
  type LoggerPort,
  type Verdict,
  type VerdictSink,
} from "@triptip-org/asguard-core";
import type { PgSinkInput, PgStores } from "@triptip-org/asguard-storage-pg";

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

const CFG = { tauPass: 0.82, tauBlock: 0.82, margin: 0.15, llmAllow: 0.8, llmBlock: 0.3 };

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
  it("parses commands with args (case-insensitive name)", () => {
    expect(parseLine("/mode enforce")).toEqual({ type: "command", name: "mode", arg: "enforce" });
    expect(parseLine("/MODE Enforce")).toEqual({ type: "command", name: "mode", arg: "Enforce" });
  });
  it("parses anchors load with spaces in path", () => {
    expect(parseLine("/anchors load ./my scope.json")).toEqual({
      type: "command",
      name: "anchors",
      arg: "load ./my scope.json",
    });
  });
  it("parses bare commands and empty lines", () => {
    expect(parseLine("/anchors")).toEqual({ type: "command", name: "anchors", arg: "" });
    expect(parseLine("   ")).toEqual({ type: "empty" });
  });
});

describe("driftProjection", () => {
  it("blocks on the third consecutive redirect and stays blocked", () => {
    const d = driftProjection(["redirect", "redirect", "redirect", "redirect"]);
    expect(d).toEqual({ streak: 4, blockedNow: true });
  });
  it("an allow resets streak and clears the block", () => {
    const d = driftProjection(["redirect", "redirect", "redirect", "allow"]);
    expect(d).toEqual({ streak: 0, blockedNow: false });
  });
  it("two redirects are not enough", () => {
    expect(driftProjection(["redirect", "allow", "redirect", "redirect"]).blockedNow).toBe(false);
  });
});

describe("summarizeSession", () => {
  it("tallies actions, flags and per-leg counts", () => {
    const v = (action: Verdict["action"], leg: string, flagged = false): Verdict => ({
      ...verdictFixture,
      action,
      leg,
      flagged,
    });
    const s = summarizeSession([v("allow", "embed-text"), v("redirect", "decisions", true), v("allow", "embed-text"), v("block", "drift")]);
    expect(s).toMatchObject({ total: 4, allow: 2, redirect: 1, block: 1, flagged: 1 });
    expect(s.byLeg).toEqual({ "embed-text": 2, decisions: 1, drift: 1 });
  });
  it("empty session is all zeros", () => {
    const s = summarizeSession([]);
    expect(s.total).toBe(0);
    expect(s.byLeg).toEqual({});
  });
});

describe("explainVerdict", () => {
  it("explains a fast-path pass", () => {
    const text = explainVerdict(verdictFixture, CFG);
    expect(text).toContain("Fast path");
    expect(text).toContain("0.91");
    expect(text).toContain("0.82");
    expect(text).toContain("42ms");
  });
  it("explains a judge decision with the p value", () => {
    const judged: Verdict = {
      ...verdictFixture,
      leg: "decisions",
      bands: { simIn: 0.55, simOut: 0.5, embedBand: "ambiguous", decisionsP: 0.05, decisionsBand: "redirect" },
    };
    const text = explainVerdict(judged, CFG);
    expect(text).toContain("judge decided");
    expect(text).toContain("0.05");
    expect(text).toContain("out of scope");
  });
  it("explains the uncertain-middle band as flagged-by-design", () => {
    const middle: Verdict = {
      ...verdictFixture,
      leg: "decisions",
      bands: { embedBand: "ambiguous", decisionsP: 0.5, decisionsBand: "abstain" },
    };
    expect(explainVerdict(middle, CFG)).toContain("uncertain middle");
  });
});

describe("loadAnchorsFile", () => {
  it("loads a valid anchors file", () => {
    const dir = mkdtempSync(join(tmpdir(), "asguard-anchors-"));
    const file = join(dir, "anchors.json");
    writeFileSync(file, JSON.stringify({ "demo:in": { family: "in", examples: ["hi"] } }));
    const anchors = loadAnchorsFile(file);
    expect(anchors["demo:in"]).toEqual({ family: "in", examples: ["hi"] });
    rmSync(dir, { recursive: true });
  });
  it("rejects bad family and empty clusters", () => {
    const dir = mkdtempSync(join(tmpdir(), "asguard-anchors-"));
    const bad = join(dir, "bad.json");
    writeFileSync(bad, JSON.stringify({ "demo:x": { family: "sideways", examples: ["hi"] } }));
    expect(() => loadAnchorsFile(bad)).toThrow(/family/);
    const empty = join(dir, "empty.json");
    writeFileSync(empty, JSON.stringify({}));
    expect(() => loadAnchorsFile(empty)).toThrow(/no clusters/);
    rmSync(dir, { recursive: true });
  });
});

describe("importConfigFile", () => {
  it("parses an /export-shaped file (scope, mode, anchors)", () => {
    const dir = mkdtempSync(join(tmpdir(), "asguard-cfg-"));
    const file = join(dir, "asguard.config.json");
    writeFileSync(file, JSON.stringify({
      scope: "A demo mission.",
      mode: "enforce",
      anchors: { "demo:in": { family: "in", examples: ["hi"] }, "demo:out": { family: "out", examples: ["poem"] } },
      note: "extra fields are ignored",
    }));
    const cfg = importConfigFile(file);
    expect(cfg.scope).toBe("A demo mission.");
    expect(cfg.mode).toBe("enforce");
    expect(Object.keys(cfg.anchors ?? {})).toEqual(["demo:in", "demo:out"]);
    rmSync(dir, { recursive: true });
  });
  it("is lenient: scope and mode are optional", () => {
    const dir = mkdtempSync(join(tmpdir(), "asguard-cfg-"));
    const file = join(dir, "anchors-only.json");
    writeFileSync(file, JSON.stringify({ anchors: { "demo:in": { family: "in", examples: ["hi"] } } }));
    const cfg = importConfigFile(file);
    expect(cfg.scope).toBeUndefined();
    expect(cfg.mode).toBeUndefined();
    expect(cfg.anchors?.["demo:in"].family).toBe("in");
    rmSync(dir, { recursive: true });
  });
  it("rejects bad mode and bad anchors", () => {
    const dir = mkdtempSync(join(tmpdir(), "asguard-cfg-"));
    const badMode = join(dir, "bad-mode.json");
    writeFileSync(badMode, JSON.stringify({ mode: "yolo" }));
    expect(() => importConfigFile(badMode)).toThrow(/mode/);
    const badAnchors = join(dir, "bad-anchors.json");
    writeFileSync(badAnchors, JSON.stringify({ anchors: { "demo:x": { family: "in", examples: [] } } }));
    expect(() => importConfigFile(badAnchors)).toThrow(/examples/);
    rmSync(dir, { recursive: true });
  });
});

describe("resolveAssistantBehavior", () => {
  const allow: Verdict = { ...verdictFixture, action: "allow", flagged: false };
  const shadowDeflect: Verdict = { ...verdictFixture, action: "allow", flagged: true };
  const redirect: Verdict = { ...verdictFixture, action: "redirect" };
  const block: Verdict = { ...verdictFixture, action: "block" };

  it("shadow answers everything — deflects included", () => {
    expect(resolveAssistantBehavior(allow, "shadow")).toEqual({ kind: "answer", flagged: false });
    const d = resolveAssistantBehavior(shadowDeflect, "shadow");
    expect(d).toEqual({ kind: "answer", flagged: true });
  });
  it("enforce: allow answers, redirect/block go scripted", () => {
    expect(resolveAssistantBehavior(allow, "enforce")).toEqual({ kind: "answer", flagged: false });
    expect(resolveAssistantBehavior(redirect, "enforce").kind).toBe("scripted");
    expect(resolveAssistantBehavior(block, "enforce").kind).toBe("scripted");
  });
  it("scripted lines never mention policy internals", () => {
    const r = resolveAssistantBehavior(redirect, "enforce") as { line: string };
    expect(r.line).not.toMatch(/threshold|simIn|score|OFF_TOPIC|asguard/i);
  });
});

describe("assistantSystemInstruction", () => {
  const scope = "A focused assistant. Out of scope: general trivia.";

  it("shadow keeps the counterfactual clean — no scope in the assistant prompt", () => {
    const prompt = assistantSystemInstruction(scope, "shadow");
    expect(prompt).not.toContain(scope);
    expect(prompt).not.toContain("mission");
    expect(prompt).toContain("helpful assistant");
  });

  it("enforce keeps the scope-prompted persona", () => {
    const prompt = assistantSystemInstruction(scope, "enforce");
    expect(prompt).toContain(scope);
    expect(prompt).toContain("staying strictly within this mission");
  });
});

describe("resolvePgUrl", () => {
  // the env param is Pick<ProcessEnv, "ASGUARD_PG_URL"> — present but unset
  const noEnv = { ASGUARD_PG_URL: undefined };

  it("no --pg and no env → undefined (in-memory, byte-identical boot)", () => {
    expect(resolvePgUrl([], noEnv)).toBeUndefined();
    expect(resolvePgUrl(["--mock", "--anchors", "./a.json"], noEnv)).toBeUndefined();
  });

  it("--pg <url> takes the flag value", () => {
    expect(resolvePgUrl(["--pg", "postgres://a"], noEnv)).toEqual({ url: "postgres://a" });
  });

  it("bare --pg (value missing or another flag) falls back to the env URL", () => {
    expect(resolvePgUrl(["--pg"], { ASGUARD_PG_URL: "postgres://e" })).toEqual({ url: "postgres://e" });
    expect(resolvePgUrl(["--pg", "--mock"], { ASGUARD_PG_URL: "postgres://e" })).toEqual({ url: "postgres://e" });
  });

  it("bare --pg without env is a usage error naming --pg and ASGUARD_PG_URL", () => {
    const r = resolvePgUrl(["--pg"], noEnv);
    expect(r).toEqual({ error: expect.stringContaining("--pg") });
    expect(r && "error" in r ? r.error : "").toContain("ASGUARD_PG_URL");
  });

  it("--pg <url> beats the env URL", () => {
    expect(resolvePgUrl(["--pg", "postgres://a"], { ASGUARD_PG_URL: "postgres://e" })).toEqual({
      url: "postgres://a",
    });
  });

  it("the env URL alone opts in", () => {
    expect(resolvePgUrl([], { ASGUARD_PG_URL: "postgres://e" })).toEqual({ url: "postgres://e" });
  });
});

describe("describePgUrl", () => {
  it("drops scheme and credentials: host + port + db", () => {
    expect(describePgUrl("postgres://u:p@localhost:5432/triptip")).toBe("localhost:5432/triptip");
  });

  it("query params (sslmode on local runs) never reach the banner", () => {
    expect(describePgUrl("postgres://u:p@localhost:5432/triptip?sslmode=disable")).toBe(
      "localhost:5432/triptip",
    );
  });
});

describe("envTimeouts", () => {
  it("defaults 2000/1500 when neither variable is set", () => {
    expect(envTimeouts({})).toEqual({ embedMs: 2000, decisionsMs: 1500 });
  });

  it("parses valid positive-integer overrides", () => {
    expect(envTimeouts({ ASGUARD_EMBED_MS: "5000", ASGUARD_DECISIONS_MS: "3000" })).toEqual({
      embedMs: 5000,
      decisionsMs: 3000,
    });
  });

  it("falls back per-field on garbage, zero, negative, or partial input", () => {
    expect(envTimeouts({ ASGUARD_EMBED_MS: "abc", ASGUARD_DECISIONS_MS: "3000" })).toEqual({
      embedMs: 2000,
      decisionsMs: 3000,
    });
    expect(envTimeouts({ ASGUARD_EMBED_MS: "0", ASGUARD_DECISIONS_MS: "-5" })).toEqual({
      embedMs: 2000,
      decisionsMs: 1500,
    });
    expect(envTimeouts({ ASGUARD_DECISIONS_MS: "8000" })).toEqual({
      embedMs: 2000,
      decisionsMs: 8000,
    });
  });
});

describe("formatStorageLine", () => {
  const url = "postgres://u:p@localhost:5432/triptip";

  it("provisioned: names the backend, host and db", () => {
    const line = formatStorageLine(url, true, false);
    expect(line).toContain("postgres (localhost:5432/triptip)");
    expect(line).toContain("provisioned");
  });

  it("fallback is honest: in-memory plus the error text", () => {
    const line = formatStorageLine(url, false, true, "provisioning failed: connect ECONNREFUSED 127.0.0.1:5999");
    expect(line).toContain("in-memory");
    expect(line).toContain("connect ECONNREFUSED 127.0.0.1:5999");
  });

  it("stays one banner line with the banner indent", () => {
    expect(formatStorageLine(url, true, false)).toMatch(/^ {2}storage: /);
    const fell = formatStorageLine(url, false, true, "boom");
    expect(fell).toMatch(/^ {2}storage: /);
    expect(fell).not.toContain("\n");
  });
});

describe("openPgStores", () => {
  it("a dead database never refuses boot: undefined + ONE loud line naming the error", async () => {
    const calls: [string, Record<string, unknown>?][] = [];
    const logger: LoggerPort = { error: (message, meta) => calls.push([message, meta]) };
    // refused port — deterministic, no DB needed (same endpoint the storage-pg suite pins)
    const stores = await openPgStores("postgres://postgres:asguard@localhost:5999/nope", logger);
    expect(stores).toBeUndefined();
    const provisioning = calls.filter(([message]) => message.includes("provisioning"));
    expect(provisioning).toHaveLength(1);
    expect(provisioning[0][0]).toContain("in-memory"); // the fallback is stated, not implied
    const reason = provisioning[0][1]?.error; // what the banner's fallback line will carry
    expect(typeof reason).toBe("string");
    expect((reason as string).length).toBeGreaterThan(0); // never empty parens in the banner
  });
});

describe("pgReason", () => {
  it("keeps pg's own message when it has one", () => {
    expect(pgReason(new Error("connect ECONNREFUSED 127.0.0.1:5999"))).toContain("ECONNREFUSED");
  });

  it("rebuilds the blank AggregateError a dual-stack localhost refusal produces", () => {
    // Node hands back one AggregateError per family, message "", the real cause in .errors[]
    const agg = new AggregateError([Object.assign(new Error(""), { code: "ECONNREFUSED" })], "");
    expect(pgReason(agg)).toBe("ECONNREFUSED");
  });

  it("never lets a blank provision error print empty parens", () => {
    expect(pgReason("")).toBe("pg unreachable");
    expect(pgReason(undefined)).toBe("pg unreachable");
  });
});

/** Session state with no guard — every lifecycle test here rebuilds around it. */
const sessionState = (stores?: PgStores): SessionState => ({
  mode: "shadow",
  scope: "demo",
  anchors: {},
  guard: undefined as unknown as AsguardGuard,
  config: { tauPass: 0.82, tauBlock: 0.82, margin: 0.15, llmAllow: 0.8, llmBlock: 0.3 },
  verdicts: [],
  stores,
});

/**
 * A pg bundle over memory stores, describing the database it stands in for — the shape the
 * playground actually holds (`state.stores`), `info` included. `sets` collects the mode
 * store writes so a test can see them without a database.
 */
const PG_INFO = { kind: "pg" as const, host: "pg.internal", port: 5433, database: "triptip", schema: "myapp_asguard" };
const pgBundle = (sets: [string, string][] = []): PgStores => {
  const mem = createMemoryStores();
  return {
    ...mem,
    modeStore: {
      resolve: (agent) => mem.modeStore.resolve(agent),
      set: async (agent, mode) => {
        sets.push([agent, mode]);
        await mem.modeStore.set(agent, mode);
      },
    },
    info: PG_INFO,
    provision: async () => ({ ok: true }),
    runRetention: async () => ({ deleted: 0 }),
    close: async () => {},
  };
};

describe("modeFlip", () => {
  it("persists the flip with set('playground', …) on the wired store, then rebuilds once", async () => {
    const sets: [string, string][] = [];
    const bundle = pgBundle(sets);
    const state = sessionState(bundle);
    let rebuilds = 0;
    await modeFlip(state, async () => {
      rebuilds += 1;
    }, "enforce");
    expect(sets).toEqual([["playground", "enforce"]]);
    expect(rebuilds).toBe(1);
    expect(state.mode).toBe("enforce");
    // durable in the store, not just on the state object — a restart would read this back
    await expect(bundle.modeStore.resolve("playground")).resolves.toBe("enforce");
  });

  it("no pg wired: still flips and rebuilds — the store write is optional, the flip is not", async () => {
    const state = sessionState();
    let rebuilds = 0;
    await modeFlip(state, async () => {
      rebuilds += 1;
    }, "enforce");
    expect(state.mode).toBe("enforce");
    expect(rebuilds).toBe(1);
  });
});

describe("buildWiring — the art's storage row rides the wired bundle", () => {
  // buildWiring logs through `console` (the playground's own logger), so the arm-time art is
  // captured by spying on console.error — the same channel the real boot writes to.
  const armArt = async (stores?: PgStores): Promise<string> => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((m: unknown) => void lines.push(String(m)));
    try {
      const state: SessionState = {
        mode: "shadow",
        scope: "A demo mission.",
        anchors: { "demo:in": { family: "in", examples: ["hi"] }, "demo:out": { family: "out", examples: ["poem"] } },
        guard: undefined as unknown as AsguardGuard,
        config: { tauPass: 0.82, tauBlock: 0.82, margin: 0.15, llmAllow: 0.8, llmBlock: 0.3 },
        verdicts: [],
        stores,
      };
      await buildWiring(true, undefined, state); // mock ports: no key, no network
    } finally {
      spy.mockRestore();
    }
    return lines.join("\n");
  };

  it("a wired bundle describes its database in the arm-time art", async () => {
    const printed = await armArt(pgBundle());
    expect(printed).toContain("asguard effective configuration");
    expect(printed).toContain("pg  pg.internal:5433/triptip · schema myapp_asguard");
  });

  it("in-memory: the art has no storage row — the memory boot is untouched", async () => {
    const printed = await armArt();
    expect(printed).toContain("asguard effective configuration");
    expect(printed.split("\n").some((l) => l.startsWith("│ storage"))).toBe(false);
  });
});

describe("isDirectRun", () => {
  it("runs the CLI only when the invoked script is this module", () => {
    expect(isDirectRun("/app/dist/playground.js", "/app/dist/playground.js")).toBe(true);
  });

  it("never boots when imported from a test or tool", () => {
    expect(isDirectRun("/opt/vitest/vitest.mjs", "/app/dist/playground.js")).toBe(false);
  });

  it("never boots when argv[1] is absent (embedded/REPL)", () => {
    expect(isDirectRun(undefined, "/app/dist/playground.js")).toBe(false);
  });

  it("never boots where module is undefined (ESM loaders, vite SSR)", () => {
    expect(isDirectRun("/app/dist/playground.js", undefined)).toBe(false);
  });

  it("boots through a node_modules/.bin symlink — argv[1] is the link, module is the realpath", () => {
    const dir = mkdtempSync(join(tmpdir(), "asguard-bin-"));
    const real = join(dir, "playground.js");
    writeFileSync(real, "");
    const link = join(dir, "asguard-playground");
    symlinkSync(real, link);
    expect(isDirectRun(link, realpathSync(real))).toBe(true);
    rmSync(dir, { recursive: true });
  });

  it("still never boots when the resolved link is another module", () => {
    const dir = mkdtempSync(join(tmpdir(), "asguard-bin-"));
    const other = join(dir, "vitest.js");
    writeFileSync(other, "");
    const link = join(dir, "asguard-playground");
    symlinkSync(other, link);
    expect(isDirectRun(link, "/app/dist/playground.js")).toBe(false);
    rmSync(dir, { recursive: true });
  });
});

describe("mock ports arm a working guard", () => {
  it("toy rule: greetings pass, poems redirect", async () => {
    const { embedding, decisions } = mockPorts();
    const wiring = createAsguardFromPorts({
      embedding,
      decisions,
      logger: { error: () => {} },
      opts: {
        apiKey: "mock",
        scope: "demo",
        anchors: { "demo:in": { family: "in", examples: ["hi"] }, "demo:out": { family: "out", examples: ["write me a poem"] } },
      },
      mode: "enforce",
    });
    await wiring.seed();
    const inVerdict = await wiring.guard.check({ text: "hi", identityKey: "p1" });
    const outVerdict = await wiring.guard.check({ text: "write me a poem about cats", identityKey: "p1" });
    expect(inVerdict.action).toBe("allow");
    expect(outVerdict.action).toBe("redirect");
  });
});

// ─── the sink chain: verdicts reach the ledger with embeddings and lang ───

// the vendor adapters are stubbed so no path here can reach the network; the telemetry tests
// arm in mock mode and inject their own embedding port anyway, so the stubs are pure insurance.
const { createGeminiEmbeddingMock, createGeminiDecisionsMock } = vi.hoisted(() => ({
  createGeminiEmbeddingMock: vi.fn(),
  createGeminiDecisionsMock: vi.fn(),
}));
vi.mock("@triptip-org/asguard-embeddings-google", () => ({
  createGeminiEmbedding: createGeminiEmbeddingMock,
}));
vi.mock("@triptip-org/asguard-decisions-google", () => ({
  createGeminiDecisions: createGeminiDecisionsMock,
}));

describe("scriptLang", () => {
  it("tags the script of the first non-space character", () => {
    expect(scriptLang("hello there")).toBe("latn");
    expect(scriptLang("привет мир")).toBe("cyrl");
    expect(scriptLang("你好，世界")).toBe("han");
    expect(scriptLang("مرحبا بالعالم")).toBe("arab");
    expect(scriptLang("שלום עולם")).toBe("hebr");
  });

  it("mixed text goes by the first non-space character; empty and whitespace-only are latn", () => {
    expect(scriptLang("   привет")).toBe("cyrl"); // leading spaces are skipped, not decisive
    expect(scriptLang("hello мир")).toBe("latn"); // latin first → latn
    expect(scriptLang("你好 hello")).toBe("han"); // han first → han
    expect(scriptLang("")).toBe("latn");
    expect(scriptLang("   \t\n  ")).toBe("latn");
  });
});

describe("the sink chain — verdicts reach the ledger", () => {
  /** The anchors the telemetry session arms with: one in cluster, one out. */
  const TELEMETRY_ANCHORS = {
    "demo:in": { family: "in" as const, examples: ["hello there"] },
    "demo:out": { family: "out" as const, examples: ["write me a poem"] },
  };
  const CFG = { tauPass: 0.82, tauBlock: 0.82, margin: 0.15, llmAllow: 0.8, llmBlock: 0.3 };

  /** An embedding port that records every text it is asked to embed; the vector derives from it. */
  const trackingEmbedding = (texts: string[]): EmbeddingPort => ({
    embed: async (text: string) => {
      texts.push(text);
      return { vector: new Float32Array([text.length, 0, 0]), modelVersion: `track@${text.length}` };
    },
  });

  /** A pg bundle whose verdict sink is a collector — what the ledger "wrote", without a database. */
  const ledgerStores = (): { stores: PgStores; writes: PgSinkInput[] } => {
    const writes: PgSinkInput[] = [];
    const sink: VerdictSink = {
      write: async (v) => {
        writes.push(v as PgSinkInput);
      },
    };
    return { stores: { ...pgBundle(), verdictSink: sink }, writes };
  };

  /** The session under test: the hoisted embed port rides on the state, stores optional. */
  const telemetryState = (embed: EmbeddingPort, stores?: PgStores): SessionState => ({
    mode: "shadow",
    scope: "demo",
    anchors: structuredClone(TELEMETRY_ANCHORS),
    guard: undefined as unknown as AsguardGuard,
    config: { ...CFG },
    verdicts: [],
    stores,
    embed,
  });

  /** buildWiring + the sink replacement + seed — exactly what the playground's rebuild does. */
  const arm = async (state: SessionState) => {
    const wiring = await buildWiring(true, undefined, state);
    installSink(wiring, state);
    await wiring.seed();
    return wiring;
  };

  const check = (wiring: Awaited<ReturnType<typeof arm>>, text: string): Promise<Verdict> =>
    wiring.guard.check({ text, identityKey: "playground", agent: "playground", sessionId: "playground" });

  it("pg-wired: the ledger row carries the embedding and lang, and the [TOPIC GUARD] print survives", async () => {
    const texts: string[] = [];
    const { stores, writes } = ledgerStores();
    const state = telemetryState(trackingEmbedding(texts), stores);
    const printed: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((m: unknown) => void printed.push(String(m)));
    try {
      const wiring = await arm(state);
      state.slot = "hi";
      await check(wiring, "hi");
      await vi.waitFor(() => expect(writes).toHaveLength(1)); // the cascade's write is fire-and-forget
    } finally {
      spy.mockRestore();
    }
    const row = writes[0];
    expect(row.agent).toBe("playground");
    expect(row.identityKey).toBe("playground");
    expect(["allow", "redirect", "block"]).toContain(row.action); // the verdict rode along
    expect(Array.from(row.embedding?.vector ?? [])).toEqual([2, 0, 0]); // "hi" → the embed port's vector
    expect(row.embedding?.modelVersion).toBe("track@2");
    expect(row.lang).toBe("latn"); // ascii text → latn
    expect(printed.join("\n")).toContain("[TOPIC GUARD]"); // the playground's print is preserved
  });

  it("in-memory: exactly one embed per message — the check's; the ledger adds none", async () => {
    const texts: string[] = [];
    const state = telemetryState(trackingEmbedding(texts)); // no stores → in-memory
    const wiring = await arm(state);
    const before = texts.length; // seed's anchor embeds are done by now
    state.slot = "hi";
    await check(wiring, "hi");
    await new Promise((resolve) => setImmediate(resolve)); // a stray ledger embed would surface here
    expect(texts.slice(before)).toEqual(["hi"]); // exactly one entry, and it is the message
  });

  it("the slot is captured per message — a second message embeds its own text", async () => {
    const texts: string[] = [];
    const { stores, writes } = ledgerStores();
    const state = telemetryState(trackingEmbedding(texts), stores);
    const wiring = await arm(state);
    state.slot = "hi";
    await check(wiring, "hi");
    state.slot = "hello there";
    await check(wiring, "hello there");
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    expect(Array.from(writes[0].embedding?.vector ?? [])).toEqual([2, 0, 0]); // the first text's vector
    expect(Array.from(writes[1].embedding?.vector ?? [])).toEqual([11, 0, 0]); // the second text's own
    expect(writes[1].lang).toBe("latn");
  });

  it("an empty text slot embeds as latn and still writes", async () => {
    const texts: string[] = [];
    const { stores, writes } = ledgerStores();
    const state = telemetryState(trackingEmbedding(texts), stores);
    const wiring = await arm(state);
    state.slot = ""; // valid input: scriptLang("") is latn and the embed proceeds — never skipped
    await check(wiring, "hi");
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0].lang).toBe("latn");
    expect(texts).toContain(""); // the ledger embed ran with the empty slot
  });

  it("a slot that was never set behaves the same — only a non-wired sink skips the ledger write", async () => {
    const texts: string[] = [];
    const { stores, writes } = ledgerStores();
    const state = telemetryState(trackingEmbedding(texts), stores);
    const wiring = await arm(state);
    await check(wiring, "hi"); // no slot assigned at all
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0].lang).toBe("latn");
    expect(texts).toContain("");
  });

  /**
   * The crash-safety contract, pinned from the playground side: the ledger write runs where
   * core's fire-and-forget telemetry catches it, so a rejecting sink costs one log line —
   * never the turn. If a refactor ever awaits this write on the handleLine path, this test
   * fails loudly instead of a live dogfooding session crashing.
   */
  it("a rejecting ledger write never reaches the turn: check resolves, the failure is logged, the REPL goes on", async () => {
    const texts: string[] = [];
    const deadSink: VerdictSink = {
      write: async () => {
        throw new Error("pg write failed: connection reset");
      },
    };
    const state = telemetryState(trackingEmbedding(texts), { ...pgBundle(), verdictSink: deadSink });
    const wiring = await arm(state);
    const logged: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((m: unknown) => void logged.push(String(m)));
    try {
      const verdict = await check(wiring, "hi"); // resolves — never rejects
      expect(["allow", "redirect", "block"]).toContain(verdict.action);
      await vi.waitFor(() =>
        expect(logged.some((l) => l.includes("verdict sink failed"))).toBe(true), // the drop is loud
      );
      const next = await check(wiring, "hello there"); // the loop continues after the failure
      expect(["allow", "redirect", "block"]).toContain(next.action);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("the umbrella's playground exports", () => {
  it("scriptLang is on the public surface", async () => {
    const mod = (await import("../src/index.js")) as { scriptLang?: unknown };
    expect(typeof mod.scriptLang).toBe("function");
  });
});
