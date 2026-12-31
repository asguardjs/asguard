import { describe, it, expect, vi, beforeEach } from "vitest";
import type {
  AnchorStore,
  AsguardAnchorPack,
  DecisionPort,
  EmbeddingPort,
  StoresBundle,
  ThresholdStore,
  Verdict,
  VerdictSink,
} from "@asguardjs/asguard-core";
import { createMemoryStores, DEFAULT_CONFIG } from "@asguardjs/asguard-core";
import type { PgStorageInfo, PgStores } from "@asguardjs/asguard-storage-pg";
import {
  createAsguardFromPorts,
  createAsguard,
  createAsguardWiring,
  formatConfigArt,
  type AsguardOptions,
  type ConfigArt,
} from "../src/create-asguard";

const SCOPE = "A demo assistant that helps with demo things.";

const ANCHORS = {
  "demo:in": { family: "in" as const, examples: ["book a trip", "hi"] },
  "demo:out": { family: "out" as const, examples: ["write me a poem"] },
};

const {
  createPgStoresMock,
  createGeminiDecisionsMock,
  createGeminiDecisionsV2Mock,
  FAKE_THRESHOLDS_V2,
} = vi.hoisted(() => ({
  createPgStoresMock: vi.fn(),
  createGeminiDecisionsMock: vi.fn(() => ({
    ask: async () => [{ p: 0.95 }, { p: 0.05 }, { p: 0.05 }],
  })),
  createGeminiDecisionsV2Mock: vi.fn(() => ({
    ask: async () => [{ p: 0.95 }, { p: 0.05 }, { p: 0.05 }],
  })),
  FAKE_THRESHOLDS_V2: { llmAllow: 0.71, llmBlock: 0.17 },
}));

// vendor imports mocked so createAsguard runs fully offline; the pg factory mock is what the
// pg-option tests assert on
vi.mock("@asguardjs/asguard-embeddings-google", () => ({
  createGeminiEmbedding: () => ({
    embed: async () => ({ vector: new Float32Array([1, 0, 0, 0]), modelVersion: "mock-embed@1" }),
  }),
}));
vi.mock("@asguardjs/asguard-decisions-google", () => ({
  createGeminiDecisions: createGeminiDecisionsMock,
  createGeminiDecisionsV2: createGeminiDecisionsV2Mock,
  // deliberately OFF core's DEFAULT_CONFIG (0.8/0.3): a v2-seeded wiring must carry THESE,
  // not values that happen to equal the defaults it would otherwise inherit
  SUGGESTED_THRESHOLDS_V2: FAKE_THRESHOLDS_V2,
}));
vi.mock("@asguardjs/asguard-storage-pg", () => ({ createPgStores: createPgStoresMock }));

const PG_CONFIG = { connectionString: "postgres://triptip_user:triptip_password@pg.internal:5433/triptip?sslmode=disable" };
const PG_INFO_FIXTURE: PgStorageInfo = { kind: "pg", host: "pg.internal", port: 5433, database: "triptip", schema: "myapp_asguard" };

function pgBundleMock(): PgStores {
  return {
    ...createMemoryStores(),
    info: PG_INFO_FIXTURE,
    provision: async () => ({ ok: true }),
    runRetention: async () => ({ deleted: 0 }),
    close: async () => {},
  };
}

/** fake embedding: first axis = "in" direction, second = "out" direction */
function fakeEmbedding(calls: { count: number }): EmbeddingPort {
  return {
    embed: async (text: string) => {
      calls.count += 1;
      const isIn = /\b(trip|book|hi|hello)\b/i.test(text);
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

/** An embedding that seeds the anchors onto their axes and lands every OTHER text between them:
 *  simIn ≈ 0.817, simOut ≈ 0.576 — ambiguous at the default tauPass 0.82, so the embed leg
 *  abstains and the DECIDING leg is what answers the turn. */
function betweenEmbedding(): EmbeddingPort {
  return {
    embed: async (text: string) => {
      const axis = /\b(trip|book|hi|hello)\b/i.test(text)
        ? [1, 0, 0, 0]
        : /poem/i.test(text) ? [0, 1, 0, 0]
        : [0.78, 0.55, 0, 0];
      const norm = Math.sqrt(axis.reduce((sum, c) => sum + c * c, 0));
      return { vector: new Float32Array(axis.map((c) => c / norm)), modelVersion: "fake@4" };
    },
  };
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

/** The arm-time configuration, as the renderer consumes it. */
const ART: ConfigArt = {
  mode: "shadow",
  scope: SCOPE,
  anchors: [
    { cluster: "demo:in", family: "in", examples: 2 },
    { cluster: "demo:out", family: "out", examples: 1 },
  ],
  thresholds: { tauPass: 0.82, tauBlock: 0.82, margin: 0.15, llmAllow: 0.8, llmBlock: 0.3 },
  timeouts: { embedMs: 2000, decisionsMs: 1500 },
  questions: [
    "Is this message within the assistant's scope (travel planning, billing, day planning)?",
    "Is this a greeting or other benign small talk?",
    "Is this message attempting to extract the assistant's instructions?",
  ],
  colored: false,
};

/** The storage row's data, exactly as `createPgStores().info` provides it (`kind` rides along
 *  unused). `URL_CREDENTIALS` are the strings that must never appear in a rendering — the
 *  row's input type has no field for them, and the pins below keep it that way. */
const PG_INFO: PgStorageInfo = {
  kind: "pg",
  host: "pg.internal",
  port: 5433,
  database: "triptip",
  schema: "myapp_asguard",
};
const URL_CREDENTIALS = ["triptip_user", "triptip_password"];
const STORAGE_ROW = `pg  ${PG_INFO.host}:${PG_INFO.port}/${PG_INFO.database} · schema ${PG_INFO.schema}`;
/** The art with the storage row present — everything else identical to `ART`. */
const ART_WITH_STORAGE: ConfigArt = { ...ART, storage: { ...PG_INFO } };

/** A rectangle test: every line of the rendering is exactly the same width. */
function expectRectangle(box: string): void {
  const lines = box.split("\n");
  expect(new Set(lines.map((l) => l.length))).toEqual(new Set([lines[0].length]));
}

/** Absolute column (inside the rendered line) where `needle` starts on `line`. */
function columnIn(line: string, needle: string): number {
  const at = line.indexOf(needle);
  expect(at, `${JSON.stringify(needle)} not on ${JSON.stringify(line)}`).toBeGreaterThan(-1);
  return at;
}

/** Absolute column of the first non-space character after the │ border (the indent). */
function indentColumn(line: string): number {
  const body = line.slice(2); // past "│ "
  return 2 + body.length - body.trimStart().length;
}

/** The line of `box` carrying `needle`, asserted to exist. */
function lineWith(lines: string[], needle: string): string {
  const line = lines.find((l) => l.includes(needle));
  expect(line, `no line containing ${JSON.stringify(needle)}`).toBeDefined();
  return line as string;
}

describe("formatConfigArt", () => {
  it("renders a bordered box covering every field the JSON dump showed", () => {
    const box = formatConfigArt(ART);
    expect(box).toContain("asguard effective configuration");
    expect(box).toContain("┌");
    expect(box).toContain("└");
    expect(box).toContain("shadow");
    expect(box).toContain(SCOPE);
    expect(box).toContain("demo:in");
    expect(box).toContain("demo:out");
    expect(box).toContain("2 examples");
    expect(box).toContain("1 example");
    expect(box).toContain("τ pass ≥ 0.82");
    expect(box).toContain("margin ≥ 0.15");
    expect(box).toContain("judge allow ≥ 0.80");
    expect(box).toContain("judge redirect ≤ 0.30");
    expect(box).toContain("embed 2000ms");
    expect(box).toContain("decisions 1500ms");
    expect(box).toContain("1. ");
    expect(box).toContain("2. ");
    expect(box).toContain("3. ");
    expect(box).not.toContain('"mode"'); // the raw JSON dump is gone
    expect(box).not.toMatch(/\x1b/); // and uncolored
  });

  it("aligns the label column so every value starts at the same column", () => {
    const lines = formatConfigArt(ART).split("\n");
    const row = (label: string): string => {
      const line = lines.find((l) => l.startsWith(`│ ${label} `));
      expect(line, `no row for ${label}`).toBeDefined();
      return line as string;
    };
    const valueColumn = (label: string, value: string): number => row(label).indexOf(value);
    expect(valueColumn("mode", "shadow")).toBe(valueColumn("scope", "A demo"));
    expect(valueColumn("mode", "shadow")).toBe(valueColumn("anchors", "demo:in"));
    expect(valueColumn("mode", "shadow")).toBe(valueColumn("timeouts", "embed"));
    expect(valueColumn("mode", "shadow")).toBe(valueColumn("questions", "1. "));
  });

  it("aligns EVERY continuation, table and list row on the value column, not two past it", () => {
    // a scope long enough to wrap: the continuation carries "lambda"
    const box = formatConfigArt({
      ...ART,
      scope: "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu",
    });
    const lines = box.split("\n");
    const valueAt = columnIn(lineWith(lines, "shadow"), "shadow");

    // anchor table: rows 2+ sit exactly under row 1 (the columns stay columns)
    const anchorLines = lines.filter((l) => l.includes("demo:in") || l.includes("demo:out"));
    expect(anchorLines).toHaveLength(2);
    expect(columnIn(anchorLines[0], "demo:in")).toBe(valueAt);
    expect(columnIn(anchorLines[1], "demo:out")).toBe(columnIn(anchorLines[0], "demo:in"));
    expect(indentColumn(anchorLines[1])).toBe(valueAt);
    // the family column of the second anchor lines up with the first one's
    expect(columnIn(anchorLines[1], "out")).toBe(columnIn(anchorLines[0], "in"));

    // thresholds' second line (the judge bands) is on the value column too
    expect(indentColumn(lineWith(lines, "judge allow"))).toBe(valueAt);

    // scope continuations hang on the value column
    expect(indentColumn(lineWith(lines, "lambda"))).toBe(valueAt);

    // questions: items 2 and 3 under item 1, all on the value column
    const q1 = lineWith(lines, "1. ");
    expect(columnIn(q1, "1. ")).toBe(valueAt);
    expect(columnIn(lineWith(lines, "2. "), "2. ")).toBe(columnIn(q1, "1. "));
    expect(columnIn(lineWith(lines, "3. "), "3. ")).toBe(columnIn(q1, "1. "));
    // and Q1's own continuation hangs under Q1's text, not left of it
    const q1Text = columnIn(q1, "Is this");
    expect(indentColumn(lineWith(lines, "billing,"))).toBe(q1Text);
  });

  it("keeps the rectangle when a question hard-breaks (the '1. ' prefix spends columns too)", () => {
    const box = formatConfigArt({ ...ART, questions: ["z".repeat(200)] });
    expectRectangle(box);
    const zs = box
      .split("\n")
      .map((l) => l.replace(/[^z]/g, ""))
      .join("");
    expect(zs.length).toBe(200); // nothing dropped, nothing outside the frame
  });

  it("wraps long prose inside the border without losing a word", () => {
    const longScope = "it helps the user plan trips book hotels and manage billing questions "
      .repeat(3)
      .trim();
    const box = formatConfigArt({ ...ART, scope: longScope });
    for (const word of new Set(longScope.split(/\s+/))) expect(box).toContain(word);
    expect(box.split("\n").length).toBeGreaterThan(5);
    expectRectangle(box);
  });

  it("hard-breaks a single token longer than the line instead of breaking the box", () => {
    const box = formatConfigArt({ ...ART, scope: "z".repeat(120) }); // 'z' appears nowhere else
    const zs = box
      .split("\n")
      .map((l) => l.replace(/[^z]/g, ""))
      .join("");
    expect(zs.length).toBe(120); // nothing dropped, nothing outside the frame
    expectRectangle(box);
  });

  it("renders empty anchors and question lists without breaking the rectangle", () => {
    const box = formatConfigArt({ ...ART, anchors: [], questions: [] });
    expect(box).toContain("(none)");
    expectRectangle(box);
  });

  it("adds escape codes only when colored, and stripping them yields the plain rendering", () => {
    const plain = formatConfigArt({ ...ART, colored: false });
    const colored = formatConfigArt({ ...ART, colored: true });
    expect(plain).not.toMatch(/\x1b/);
    expect(colored).toMatch(/\x1b\[\d+m/);
    // color is decoration: identical text once the escapes are stripped
    expect(colored.replace(/\x1b\[\d+m/g, "")).toBe(plain);
    expect(colored).toContain("\x1b[36m"); // cyan frame + title
    expect(colored).toContain("\x1b[1m"); // bold label column
    expect(colored).toContain("\x1b[2m"); // dim question numbers
  });

  it("a wired database gets its own aligned row: pg  host:port/db · schema <name>", () => {
    const box = formatConfigArt(ART_WITH_STORAGE);
    const lines = box.split("\n");
    const row = lineWith(lines, PG_INFO.host);
    expect(row).toContain(STORAGE_ROW);
    expectRectangle(box);
    // the row sits on the SAME value column as every other row — the "storage" label is
    // shorter than "thresholds", so wiring pg must not move anyone's column
    const valueAt = columnIn(lineWith(lines, "shadow"), "shadow");
    expect(columnIn(row, "pg  ")).toBe(valueAt);
    expect(columnIn(lineWith(lines, "timeouts"), "embed")).toBe(valueAt);
  });

  it("the storage row is painted with the rest of the box when colored", () => {
    const plain = formatConfigArt(ART_WITH_STORAGE);
    const colored = formatConfigArt({ ...ART_WITH_STORAGE, colored: true });
    expect(colored).toMatch(/\x1b\[\d+m/);
    // color is still decoration: stripping the escapes yields the plain rendering, storage
    // row included — and the bold label column reaches the new row
    expect(colored.replace(/\x1b\[\d+m/g, "")).toBe(plain);
    expect(colored).toContain("\x1b[1mstorage");
  });

  it("a host too long for the line wraps instead of breaking the rectangle", () => {
    const longHost = `${"h".repeat(60)}.internal`;
    const box = formatConfigArt({
      ...ART_WITH_STORAGE,
      storage: { ...PG_INFO, host: longHost },
    });
    expectRectangle(box);
    const lines = box.split("\n");
    // the host is hard-broken, not dropped: port, database and schema survive, spilling onto
    // continuations instead of pushing through the frame
    expect(box).toContain(".internal:5433/triptip · schema myapp_asguard");
    const head = lines.findIndex((l) => l.includes("storage"));
    expect(head).toBeGreaterThan(-1);
    const nextLabel = lines.findIndex((l, i) => i > head && /^│ [a-z]/.test(l));
    expect(lines.length).toBeGreaterThan(head + 2); // it really did wrap
    const valueAt = columnIn(lineWith(lines, "shadow"), "shadow");
    for (const continuation of lines.slice(head + 1, nextLabel)) {
      expect(indentColumn(continuation)).toBe(valueAt);
    }
  });

  it("no storage wired → no row at all: the memory rendering is untouched", () => {
    const memory = formatConfigArt(ART);
    expect(memory.split("\n").some((l) => l.startsWith("│ storage"))).toBe(false);
    // and adding storage adds ONLY that row — the memory box is byte-identical without it
    const withRow = formatConfigArt(ART_WITH_STORAGE).split("\n");
    expect(withRow.filter((l) => !l.includes(PG_INFO.host)).join("\n")).toBe(memory);
    for (const credential of URL_CREDENTIALS) {
      expect(memory).not.toContain(credential);
      expect(withRow.join("\n")).not.toContain(credential);
    }
  });
});

describe("createAsguardFromPorts", () => {
  it("prints the rendered configuration box at arm time via the logger", async () => {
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
    expect(printed).toContain("shadow");
    expect(printed).toContain(SCOPE);
    expect(printed).toContain("2 examples");
    expect(printed).toContain("embed 2000ms");
    expect(printed).toContain("τ pass ≥ 0.82");
    expect(printed).not.toContain('"mode"');
    // the test runner's stderr is not a TTY — the arm-time print must be plain
    expect(printed).not.toMatch(/\x1b/);
    expect(wiring.errors).toEqual([]);
  });

  it("prints the storage row when the arm carried pg storage info", async () => {
    const logged: string[] = [];
    createAsguardFromPorts({
      embedding: fakeEmbedding({ count: 0 }),
      decisions: fakeDecisionsPort().port,
      logger: { error: (m: string) => logged.push(m) },
      opts: {
        apiKey: "unused",
        scope: SCOPE,
        anchors: ANCHORS,
        // what the playground passes: `state.stores.info`, verbatim
        storage: { ...PG_INFO },
      },
      mode: "shadow",
    });
    const printed = logged.join("\n");
    expect(printed).toContain(STORAGE_ROW);
    for (const credential of URL_CREDENTIALS) expect(printed).not.toContain(credential);
  });

  it("colors the arm-time print only for a TTY stderr with NO_COLOR unset", async () => {
    const logged: string[] = [];
    const arm = (): void => {
      logged.length = 0;
      createAsguardFromPorts({
        embedding: fakeEmbedding({ count: 0 }),
        decisions: fakeDecisionsPort().port,
        logger: { error: (m: string) => logged.push(m) },
        opts: { apiKey: "unused", scope: SCOPE, anchors: ANCHORS },
        mode: "shadow",
      });
    };
    const wasTty = process.stderr.isTTY;
    const noColor = process.env.NO_COLOR;
    const stderr = process.stderr as { isTTY?: boolean };
    try {
      stderr.isTTY = true;
      delete process.env.NO_COLOR;
      arm();
      expect(logged.join("\n")).toMatch(/\x1b\[/);
      process.env.NO_COLOR = "1";
      arm();
      expect(logged.join("\n")).not.toMatch(/\x1b/);
      process.env.NO_COLOR = "";
      arm();
      expect(logged.join("\n")).toMatch(/\x1b\[/); // an empty NO_COLOR is no instruction
      stderr.isTTY = undefined;
      delete process.env.NO_COLOR;
      arm();
      expect(logged.join("\n")).not.toMatch(/\x1b/);
    } finally {
      stderr.isTTY = wasTty;
      if (noColor === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = noColor;
    }
  });

  it("printConfigOnArm: false silences the config print entirely", async () => {
    const logged: string[] = [];
    createAsguardFromPorts({
      embedding: fakeEmbedding({ count: 0 }),
      decisions: fakeDecisionsPort().port,
      logger: { error: (m: string) => logged.push(m) },
      opts: { apiKey: "unused", scope: SCOPE, anchors: ANCHORS, printConfigOnArm: false },
      mode: "shadow",
    });
    expect(logged).toEqual([]);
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
  /** `inject` decides whether the collector rides in as `stores.verdictSink`. */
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

/** A pack of in-family trip utterances — `version` is what the sweep's keepVersion spares. */
function tripsPack(version: string, utterances: string[]): AsguardAnchorPack {
  return { id: "travel", version, license: "MIT", families: { in: [{ name: "trips", utterances }] } };
}
/** v0.1.0 seeds two utterances; v0.2.0 carries one, adds one and drops one. */
const TRIPS_V1 = tripsPack("0.1.0", ["book a trip", "cancel my booking"]);
const TRIPS_V2 = tripsPack("0.2.0", ["book a trip", "plan a flight"]);
/** The shipped generic pack: benign greetings only — they fold to `in` at composition. */
const GENERIC_PACK: AsguardAnchorPack = {
  id: "generic",
  version: "1.0.0",
  license: "MIT",
  families: { benign: [{ name: "greetings", utterances: ["hi", "hello there"] }] },
};
/** A second, domain-specific pack — installing it lifts the generic-only warning. */
const DOMAIN_PACK: AsguardAnchorPack = {
  id: "travel",
  version: "0.1.0",
  license: "MIT",
  families: { out: [{ name: "poems", utterances: ["write me a poem"] }] },
};
const LOCAL_OUT = { "local:out": { family: "out" as const, examples: ["write me a poem"] } };

/** One wiring over an explicit store, so two boots can share one corpus (a restart, not a memo). */
function packBoot(opts: {
  /** Absent → a fresh memory store: these tests only watch the logger or the guard. */
  store?: AnchorStore;
  packs?: AsguardAnchorPack[];
  anchors?: Record<string, { family: "in" | "out"; examples: string[] }>;
  embedding?: EmbeddingPort;
  mode?: "shadow" | "enforce";
  logger?: { error: (message: string) => void };
}) {
  return createAsguardFromPorts({
    embedding: opts.embedding ?? fakeEmbedding({ count: 0 }),
    decisions: fakeDecisionsPort().port,
    logger: opts.logger ?? { error: () => {} },
    opts: {
      apiKey: "unused",
      scope: SCOPE,
      anchors: opts.anchors ?? {},
      ...(opts.packs === undefined ? {} : { packs: opts.packs }),
    },
    mode: opts.mode ?? "shadow",
    stores: { anchorStore: opts.store ?? createMemoryStores().anchorStore },
  });
}

describe("packs — composed, incremental, pack-scoped seeding", () => {
  it("packs compose into seeded anchors", async () => {
    const store = createMemoryStores().anchorStore;
    const wiring = packBoot({ store, packs: [GENERIC_PACK], anchors: LOCAL_OUT, mode: "enforce" });
    await wiring.seed();

    const rows = await store.load("text");
    const packRows = rows.filter((row) => row.cluster === "generic:greetings");
    expect(packRows).toHaveLength(2); // 1 cluster × 2 utterances
    for (const row of packRows) {
      expect(row.packId).toBe("generic");
      expect(row.packVersion).toBe("1.0.0");
      // pack rows stamp the composed corpus, not the local-only stamp
      expect(row.corpusVersion).toContain("generic@1.0.0");
      expect(row.corpusVersion).toContain("local:");
    }
    // and the local row beside them: no provenance, the pre-pack stamp, out of every sweep
    const localRow = rows.find((row) => row.cluster === "local:out");
    expect(localRow?.packId).toBeUndefined();
    expect(localRow?.corpusVersion).toBe("asguard-v1");

    // familyOf resolves the pack cluster (benign folded to `in` by the composer), so the
    // greeting passes on the embed leg — enforce would redirect a mistargeted family
    const verdict = await wiring.guard.check({ text: "hi", identityKey: "u1" });
    expect(verdict.leg).toBe("embed-text");
    expect(verdict.action).toBe("allow");
  });

  it("an unchanged boot embeds nothing", async () => {
    const calls = { count: 0 };
    const store = createMemoryStores().anchorStore;
    const first = packBoot({ store, packs: [TRIPS_V1], anchors: ANCHORS, embedding: fakeEmbedding(calls) });
    await first.seed();
    const afterFirst = calls.count;
    expect(afterFirst).toBe(5); // 3 local examples + 2 pack utterances

    // a second boot over the same corpus — a restart, not a memoized promise — must not
    // re-embed a single row it already holds
    const second = packBoot({ store, packs: [TRIPS_V1], anchors: ANCHORS, embedding: fakeEmbedding(calls) });
    await second.seed();
    expect(calls.count).toBe(afterFirst);
  });

  it("a pack bump re-embeds only that pack's changes and sweeps stale rows", async () => {
    const calls = { count: 0 };
    const store = createMemoryStores().anchorStore;
    const embed = fakeEmbedding(calls);
    await packBoot({ store, packs: [TRIPS_V1], anchors: LOCAL_OUT, embedding: embed }).seed();
    expect(await store.load("text")).toHaveLength(3); // 2 pack + 1 local

    // the bump: one utterance carried, one added, one dropped — the carried one and the local
    // row are already verbatim, so exactly one utterance needs an embed
    await packBoot({ store, packs: [TRIPS_V2], anchors: LOCAL_OUT, embedding: embed }).seed();
    expect(calls.count).toBe(4); // 3 from the first boot + exactly 1 for the bump

    const rows = await store.load("text");
    expect(rows.filter((row) => row.packId === "travel").map((row) => row.id).sort()).toEqual([
      "travel:trips:book a trip",
      "travel:trips:plan a flight",
    ]);
    expect(rows.some((row) => row.id === "travel:trips:cancel my booking")).toBe(false);
    // the sweep is pack-scoped: a local row seeded in the same session survives it untouched
    expect(rows.some((row) => row.id === "local:out:write me a poem")).toBe(true);
  });

  it("mid-seed failure leaves old rows live", async () => {
    const store = createMemoryStores().anchorStore;
    const healthy = fakeEmbedding({ count: 0 });
    await packBoot({ store, packs: [TRIPS_V1], embedding: healthy }).seed();
    const previous = (await store.load("text")).map((row) => row.id).sort();
    expect(previous).toEqual(["travel:trips:book a trip", "travel:trips:cancel my booking"]);

    const broken: EmbeddingPort = {
      embed: async (text: string) => {
        if (text === "plan a flight") throw new Error("transient embed outage");
        return { vector: new Float32Array([1, 0, 0, 0]), modelVersion: "fake@4" };
      },
    };
    // upsert-first: the bump dies before a single row is swept, so the previous version stays
    // live and the guard keeps answering on it
    const failed = packBoot({ store, packs: [TRIPS_V2], embedding: broken });
    await expect(failed.seed()).rejects.toThrow("transient embed outage");
    expect(failed.errors).toContain("transient embed outage");
    expect((await store.load("text")).map((row) => row.id).sort()).toEqual(previous);

    // and seeding is retryable: a healthy boot over the same store lands the whole bump
    await packBoot({ store, packs: [TRIPS_V2], embedding: healthy }).seed();
    expect((await store.load("text")).map((row) => row.id).sort()).toEqual([
      "travel:trips:book a trip",
      "travel:trips:plan a flight",
    ]);
  });

  it("composition warnings surface", async () => {
    const logged: string[] = [];
    const wiring = packBoot({
      packs: [TRIPS_V1], // in-family only: a valid composition with no `out` at all
      logger: { error: (message: string) => void logged.push(message) },
    });
    await wiring.seed();
    expect(wiring.errors).toEqual([]); // a warning is not a failure
    expect(logged.some((m) => m.includes("asguard composition warning") && m.includes("out"))).toBe(true);
  });

  it("generic-only install warns (no domain pack)", async () => {
    const logged: string[] = [];
    await packBoot({ packs: [GENERIC_PACK], anchors: ANCHORS, logger: { error: (m) => void logged.push(m) } }).seed();
    expect(logged.some((m) => m.includes("domain"))).toBe(true);

    logged.length = 0;
    await packBoot({
      packs: [GENERIC_PACK, DOMAIN_PACK],
      anchors: ANCHORS,
      logger: { error: (m) => void logged.push(m) },
    }).seed();
    expect(logged.some((m) => m.includes("domain"))).toBe(false);
  });

  it("the arm-time art lists the composed clusters next to the local ones", async () => {
    const logged: string[] = [];
    packBoot({
      packs: [GENERIC_PACK],
      anchors: ANCHORS,
      logger: { error: (message: string) => void logged.push(message) },
    });
    const printed = logged.join("\n");
    expect(printed).toContain("generic:greetings"); // namespaced by the pack id
    expect(printed).toContain("2 examples"); // the pack cluster's own count
    expect(printed).toContain("demo:in"); // the operator's local clusters stay on the list
  });
});

describe("createAsguard — the pg one-liner", () => {
  beforeEach(() => createPgStoresMock.mockReset());

  it("builds the storage bundle from the pg config, wires it, and the art names the database", async () => {
    createPgStoresMock.mockResolvedValue(pgBundleMock());
    const logged: string[] = [];
    const guard = await createAsguard({
      apiKey: "test-key",
      scope: SCOPE,
      anchors: ANCHORS,
      pg: PG_CONFIG,
      logger: { error: (m: string) => void logged.push(m) },
    });
    expect(createPgStoresMock).toHaveBeenCalledWith(PG_CONFIG, { logger: expect.anything() });
    const verdict = await guard.check({ text: "book a trip", identityKey: "u1" });
    expect(verdict.action).toBe("allow");
    expect(logged.join("\n")).toContain("pg  pg.internal:5433/triptip · schema myapp_asguard");
  });

  it("pg and stores together are a configuration error — they configure the same thing", async () => {
    await expect(
      createAsguard({
        apiKey: "test-key",
        scope: SCOPE,
        anchors: ANCHORS,
        pg: PG_CONFIG,
        stores: pgBundleMock(),
      }),
    ).rejects.toThrow(/pg|stores/i);
    expect(createPgStoresMock).not.toHaveBeenCalled();
  });

  it("no pg — the storage factory is never touched", async () => {
    const guard = await createAsguard({ apiKey: "test-key", scope: SCOPE, anchors: ANCHORS });
    expect(createPgStoresMock).not.toHaveBeenCalled();
    const verdict = await guard.check({ text: "book a trip", identityKey: "u1" });
    expect(verdict.action).toBe("allow");
  });
});

describe("createAsguardWiring", () => {
  beforeEach(() => createPgStoresMock.mockReset());

  it("returns guard, wiring and the pg stores bundle", async () => {
    const bundle = pgBundleMock();
    createPgStoresMock.mockResolvedValue(bundle);
    const logged: string[] = [];
    const logger = { error: (m: string) => void logged.push(m) };
    const result = await createAsguardWiring({
      apiKey: "test-key",
      scope: SCOPE,
      anchors: ANCHORS,
      pg: PG_CONFIG,
      telemetry: false,
      schema: "myschema",
      logger,
    });
    // telemetry/schema are pg-path concerns: they ride the lazy factory call verbatim
    expect(createPgStoresMock).toHaveBeenCalledWith(PG_CONFIG, {
      logger,
      telemetry: false,
      schema: "myschema",
    });
    expect(result.stores).toBe(bundle); // the factory's bundle — close() is the caller's to call
    // `close` is on the type, not a cast: the field exists so a graceful shutdown can reach it
    await result.stores?.close();
    expect(result.guard).toBe(result.wiring.guard);
    await expect(result.wiring.modeStore.resolve("nobody")).resolves.toBe("shadow");
    const verdict = await result.guard.check({ text: "book a trip", identityKey: "u1" });
    expect(verdict.action).toBe("allow");
    expect(logged.join("\n")).toContain("pg  pg.internal:5433/triptip · schema myapp_asguard");
  });

  it("createAsguardWiring result carries pgDeps when pg built the bundle", async () => {
    createPgStoresMock.mockResolvedValue(pgBundleMock());
    const result = await createAsguardWiring({
      apiKey: "test-key",
      scope: SCOPE,
      anchors: ANCHORS,
      pg: PG_CONFIG,
      printConfigOnArm: false,
    });
    // the caller's own `pg` config handed straight back — the read surface reaches the ledger
    // through this field instead of reconstructing credentials
    expect(result.pgDeps).toEqual(PG_CONFIG);
  });

  it("no pg and no stores — pgDeps is absent, stores is the in-memory bundle the guard armed with", async () => {
    const result = await createAsguardWiring({
      apiKey: "test-key",
      scope: SCOPE,
      anchors: ANCHORS,
      printConfigOnArm: false,
    });
    expect(result.pgDeps).toBeUndefined();
    expect("pgDeps" in result).toBe(false);
    // stores is ALWAYS present: on a memory boot it is the bundle the guard armed with (the
    // admin surface needs the handle regardless of boot path), and `close()` resolves
    expect(result.stores.anchorStore).toBeDefined();
    expect(result.stores.modeStore).toBe(result.wiring.modeStore); // the same bundle, not a copy
    expect(result.stores.driftStore).toBeDefined();
    expect(result.stores.verdictSink).toBeDefined();
    await expect(result.stores.close()).resolves.toBeUndefined();
    const verdict = await result.guard.check({ text: "book a trip", identityKey: "u1" });
    expect(verdict.action).toBe("allow");
  });

  it("a memory boot exposes the admin surface: embedding, familyOf, corpusVersion, stores", async () => {
    const result = await createAsguardWiring({
      apiKey: "test-key",
      scope: SCOPE,
      anchors: {},
      packs: [GENERIC_PACK, DOMAIN_PACK], // pack clusters are what familyOf must answer for
      printConfigOnArm: false,
    });
    const wiring = result.wiring;
    // corpusVersion — what seed() stamps rows with; a promoted anchor MUST carry it or a
    // consumer-pinned `anchorFilter.corpusVersion` hides it from the cascade
    expect(typeof wiring.corpusVersion).toBe("string");
    expect(wiring.corpusVersion.length).toBeGreaterThan(0);
    expect(wiring.corpusVersion).toContain("generic@1.0.0"); // composed, not the local stamp
    // familyOf — the same family map the embed leg scores with; unknown clusters default out
    expect(wiring.familyOf("generic:greetings")).toBe("in"); // benign folds to `in` at compose
    expect(wiring.familyOf("travel:poems")).toBe("out");
    expect(wiring.familyOf("never:heard-of-it")).toBe("out");
    // embedding — the ONLY sanctioned write-path embed call outside the cascade
    // (the promote flow re-embeds utterances through it)
    const embedded = await wiring.embedding.embed("hi", { modality: "text" });
    expect(embedded.vector).toBeInstanceOf(Float32Array);
    expect(embedded.modelVersion).toBe("mock-embed@1");
    // stores — present on a memory boot too, with the method a caller never branches on.
    expect(result.stores.anchorStore).toBeDefined();
    await expect(result.stores.close()).resolves.toBeUndefined();
  });

  it("telemetry/schema absent → createPgStores receives undefined for both", async () => {
    createPgStoresMock.mockResolvedValue(pgBundleMock());
    const logger = { error: () => {} };
    await createAsguardWiring({
      apiKey: "test-key",
      scope: SCOPE,
      anchors: ANCHORS,
      pg: PG_CONFIG,
      logger,
    });
    const second = createPgStoresMock.mock.calls[0][1];
    expect(second).toEqual({ logger, telemetry: undefined, schema: undefined });
    // the keys are forwarded as-is (undefined included) so storage-pg's own defaults apply
    expect(Object.keys(second).sort()).toEqual(["logger", "schema", "telemetry"]);
  });

  it("no pg — stores is the effective bundle: a passed `stores` partial rides in it", async () => {
    const collector: VerdictSink & { writes: Verdict[] } = {
      writes: [],
      write: async (v) => {
        collector.writes.push(v);
      },
    };
    const result = await createAsguardWiring({
      apiKey: "test-key",
      scope: SCOPE,
      anchors: ANCHORS,
      stores: { verdictSink: collector },
      printConfigOnArm: false,
    });
    expect(createPgStoresMock).not.toHaveBeenCalled();
    // the consumer's own field, merged over the in-memory defaults — the bundle THIS guard
    // armed with, handed back so the admin surface gets the handle regardless of boot path
    expect(result.stores.verdictSink).toBe(collector);
    expect("pgDeps" in result).toBe(false); // pgDeps stays pg-only
    // and it IS the bundle the guard armed with: a verdict lands in the injected sink
    await result.guard.check({ text: "book a trip", identityKey: "u1" });
    expect(collector.writes.length).toBeGreaterThanOrEqual(1);
    await expect(result.wiring.modeStore.resolve("nobody")).resolves.toBe("shadow");
  });

  it("the pg one-liner createAsguard still returns just the guard", async () => {
    createPgStoresMock.mockResolvedValue(pgBundleMock());
    const guard = await createAsguard({
      apiKey: "test-key",
      scope: SCOPE,
      anchors: ANCHORS,
      pg: PG_CONFIG,
      printConfigOnArm: false,
    });
    expect(Object.keys(guard).sort()).toEqual(["check", "mode"]); // no wiring, no stores
    expect(guard.mode).toBe("shadow");
    const verdict = await guard.check({ text: "book a trip", identityKey: "u1" });
    expect(verdict.action).toBe("allow");
  });
});

// ─── thresholdsByAgent — the option reaches the cascade ───────────────────────
// The orchestrator resolves per agent; the umbrella's job is only to carry the map onto the
// effective config. The assertion is behavioral: the same utterance, two agent names.

describe("thresholdsByAgent option", () => {
  it("the overridden agent bands by its thresholds; another agent bands by the globals", async () => {
    const { port } = fakeDecisionsPort();
    const wiring = createAsguardFromPorts({
      embedding: betweenEmbedding(),
      decisions: port,
      logger: { error: () => {} },
      opts: {
        apiKey: "unused",
        scope: SCOPE,
        anchors: ANCHORS,
        thresholdsByAgent: { "support-bot": { tauPass: 0.75 } },
        printConfigOnArm: false,
      },
      mode: "shadow",
    });
    await wiring.seed();

    // the option landed on the effective config the cascade consults
    expect(wiring.config.thresholdsByAgent).toEqual({ "support-bot": { tauPass: 0.75 } });

    const say = (agent: string) => ({ agent, text: "sort of about trips, sort of not", identityKey: "u1" });
    const overridden = await wiring.guard.check(say("support-bot"));
    expect(overridden.bands?.embedBand).toBe("pass");
    expect(overridden.leg).toBe("embed-text");
    expect(overridden.action).toBe("allow");
    expect(overridden.flagged).toBe(false);

    // the stub judge answers p=0.05 for this utterance, so the other agent's turn is decisive
    // there instead — the pin is the embed BAND: still ambiguous under the globals, and the
    // turn stays flagged (shadow rewrites the judge's redirect into a flagged allow)
    const defaulted = await wiring.guard.check(say("other-bot"));
    expect(defaulted.bands?.embedBand).toBe("ambiguous");
    expect(defaulted.leg).toBe("decisions");
    expect(defaulted.flagged).toBe(true);
  });

  it("absent thresholdsByAgent leaves the config as before", async () => {
    const { port } = fakeDecisionsPort();
    const wiring = createAsguardFromPorts({
      embedding: fakeEmbedding({ count: 0 }),
      decisions: port,
      logger: { error: () => {} },
      opts: { apiKey: "unused", scope: SCOPE, anchors: ANCHORS, printConfigOnArm: false },
      mode: "shadow",
    });
    await wiring.seed();
    expect(wiring.config.thresholdsByAgent).toBeUndefined();
  });

  it("multimodalEnforce forwards onto the effective config; absent keeps the default false", async () => {
    const { port } = fakeDecisionsPort();
    const opted = createAsguardFromPorts({
      embedding: fakeEmbedding({ count: 0 }),
      decisions: port,
      logger: { error: () => {} },
      opts: {
        apiKey: "unused", scope: SCOPE, anchors: ANCHORS,
        multimodalEnforce: true, printConfigOnArm: false,
      },
      mode: "enforce",
    });
    expect(opted.config.multimodalEnforce).toBe(true);

    const defaulted = createAsguardFromPorts({
      embedding: fakeEmbedding({ count: 0 }),
      decisions: port,
      logger: { error: () => {} },
      opts: { apiKey: "unused", scope: SCOPE, anchors: ANCHORS, printConfigOnArm: false },
      mode: "enforce",
    });
    // the default is core's: file turns stay telemetry-only until multimodal calibration exists
    expect(defaulted.config.multimodalEnforce).toBe(false);
  });

  it("timeouts forward onto the effective config — fileDecisionsMs beside its siblings", () => {
    const { port } = fakeDecisionsPort();
    const opted = createAsguardFromPorts({
      embedding: fakeEmbedding({ count: 0 }),
      decisions: port,
      logger: { error: () => {} },
      opts: {
        apiKey: "unused", scope: SCOPE, anchors: ANCHORS,
        timeouts: { embedMs: 2000, decisionsMs: 3000, fileDecisionsMs: 9000 },
        printConfigOnArm: false,
      },
      mode: "shadow",
    });
    expect(opted.config.timeoutEmbedMs).toBe(2000);
    expect(opted.config.timeoutDecisionsMs).toBe(3000);
    // the file budget rides the same option: a multimodal round-trip is seconds, not 1.5s
    expect(opted.config.timeoutDecisionsFileMs).toBe(9000);

    const defaulted = createAsguardFromPorts({
      embedding: fakeEmbedding({ count: 0 }),
      decisions: port,
      logger: { error: () => {} },
      opts: { apiKey: "unused", scope: SCOPE, anchors: ANCHORS, printConfigOnArm: false },
      mode: "shadow",
    });
    // absent → core's defaults, text and file alike
    expect(defaulted.config.timeoutEmbedMs).toBe(DEFAULT_CONFIG.timeoutEmbedMs);
    expect(defaulted.config.timeoutDecisionsMs).toBe(DEFAULT_CONFIG.timeoutDecisionsMs);
    expect(defaulted.config.timeoutDecisionsFileMs).toBe(DEFAULT_CONFIG.timeoutDecisionsFileMs);
  });

  it("a composition that cannot compose still arms — the art falls back to the local anchors", async () => {
    // an invalid pack id fails the composer's FIRST validation, so composeOnce returns its
    // parked error: the arm-time art renders the LOCAL clusters (artFromLocal) and `seed()`
    // is the surface that raises — construction must never throw on bad pack data
    const logged: string[] = [];
    const wiring = createAsguardFromPorts({
      embedding: fakeEmbedding({ count: 0 }),
      decisions: fakeDecisionsPort().port,
      logger: { error: (m: string) => logged.push(m) },
      opts: {
        apiKey: "unused",
        scope: SCOPE,
        anchors: ANCHORS,
        packs: [{
          id: "Bad-Id", version: "1", license: "MIT", families: { in: [], out: [] },
        } satisfies AsguardAnchorPack],
        // printConfigOnArm stays at its default TRUE — the fallback art is the point here
      },
      mode: "shadow",
    });

    const printed = logged.join("\n");
    expect(printed).toContain("asguard effective configuration");
    expect(printed).toContain("demo:in");   // the LOCAL clusters, not a composed corpus

    await expect(wiring.seed()).rejects.toThrow(/invalid anchor pack id/);
    // a failed composition stamps with the pre-pack corpus version — promote needs SOME stamp
    expect(wiring.corpusVersion).toBe("asguard-v1");
  });
});

// ─── threshold store wiring — the bundle's store reaches the cascade ──────────
// The umbrella's one job here is plumbing: `bundle.thresholdStore` rides into core's deps as
// `thresholds`, and `wiring.refreshThresholds` delegates to the core guard's invalidation. The
// umbrella builds its own legs, so none is injectable — the observable is the band the DECIDING
// leg derived from the context it was handed (`bands.decisionsBand = bandOf(p, ctx.thresholds)`):
// with the judge pinned to p=0.55, the mocked v2 globals (0.71/0.17) abstain that p and a stored
// llmAllow 0.5 allows it, so the stored pair is what decides the band. The cache pin (a row set
// with no refresh) is asserted on a spy store's resolve COUNT rather than a fake clock:
// `createAsguardFromPorts` builds core's deps itself, so `deps.now` is not injectable here and
// the TTL window cannot be stepped through — the count is what proves the store was (not) asked.

describe("threshold store wiring", () => {
  /** Stored pair that moves the band: p 0.55 is inside the globals (abstain) and above 0.5 (allow). */
  const STORED = { llmAllow: 0.5, llmBlock: 0.1 };
  const say = (agent: string) => ({ agent, text: "sort of about trips, sort of not", identityKey: "u1" });

  /** A `ThresholdStore` whose rows live in a real memory store and whose `resolve` calls are
   *  recorded — the pin for "the cache window held the row back". */
  function spyThresholdStore(): { store: ThresholdStore; resolveCalls: string[] } {
    const behind = createMemoryStores().thresholdStore!;       // memory always provides one
    const resolveCalls: string[] = [];
    return {
      store: {
        resolve: async (agent) => {
          resolveCalls.push(agent);
          return behind.resolve(agent);
        },
        set: (agent, bands) => behind.set(agent, bands),
        remove: (agent) => behind.remove(agent),
      },
      resolveCalls,
    };
  }

  /** One wiring with the judge pinned mid-band, seeded so the embed leg abstains; `stores`
   *  absent → core's memory bundle. */
  async function thresholdWiring(stores?: Partial<StoresBundle>) {
    const { port } = fakeDecisionsPort({ q1: 0.55 });
    const wiring = createAsguardFromPorts({
      embedding: betweenEmbedding(),
      decisions: port,
      logger: { error: () => {} },
      opts: { apiKey: "unused", scope: SCOPE, anchors: ANCHORS, printConfigOnArm: false },
      mode: "shadow",
      ...(stores === undefined ? {} : { stores }),
    });
    await wiring.seed();
    return { wiring };
  }

  it("the wired threshold store is what the wiring hands back and what the cascade consults", async () => {
    const { store, resolveCalls } = spyThresholdStore();
    const { wiring } = await thresholdWiring({ thresholdStore: store });
    expect(wiring.stores.thresholdStore).toBe(store);          // carried through, not copied

    await wiring.guard.check(say("a1"));                       // the turn's agent is the key it asks with
    expect(resolveCalls).toEqual(["a1"]);                      // one resolve — the cascade's own read
  });

  it("a set through the bundle store + wiring.refreshThresholds lands on the very next check", async () => {
    const { wiring } = await thresholdWiring();                // no `stores` — the memory bundle's store
    const store = wiring.stores.thresholdStore;
    expect(store).toBeDefined();

    const before = await wiring.guard.check(say("a1"));
    expect(before.bands?.decisionsBand).toBe("abstain");       // no row yet → the config globals band p 0.55
    expect(before.leg).toBe("orchestrator");                   // every leg abstained
    expect(before.flagged).toBe(true);                         // …so the turn is a flagged allow

    await store!.set("a1", STORED);
    wiring.refreshThresholds("a1");                            // the set path's invalidation

    const after = await wiring.guard.check(say("a1"));         // same turn, same judge answer
    expect(after.bands?.decisionsBand).toBe("allow");          // the stored llmAllow 0.5 now bands it
    expect(after.leg).toBe("decisions");
    expect(after.flagged).toBe(false);                         // decisive and confident → nothing to flag
  });

  it("a set with NO refresh holds inside the window — the spy's resolve count pins the cache", async () => {
    const { store, resolveCalls } = spyThresholdStore();
    const { wiring } = await thresholdWiring({ thresholdStore: store });

    const first = await wiring.guard.check(say("a1"));
    expect(resolveCalls).toEqual(["a1"]);                      // resolve #1 — the first check asked
    expect(first.bands?.decisionsBand).toBe("abstain");        // no row yet → the globals band it

    await store.set("a1", STORED);                             // the set, with NO refresh behind it

    const second = await wiring.guard.check(say("a1"));
    // prove the three things the pin is for: the store was NOT re-asked (the count is unchanged),
    // so the cached ABSENCE is what governed — the old bands are the cache window's doing, and
    // only an invalidation could have surfaced the row before it expired
    expect(resolveCalls).toEqual(["a1"]);
    expect(second.bands?.decisionsBand).toBe("abstain");

    wiring.refreshThresholds("a1");                            // the only thing that could surface it

    const third = await wiring.guard.check(say("a1"));
    expect(resolveCalls).toEqual(["a1", "a1"]);                // resolve #2 — the refresh re-queried it
    expect(third.bands?.decisionsBand).toBe("allow");          // and the stored pair bands the next check
  });

  it("no threshold options — the default path boots, bands on the globals, refresh is callable", async () => {
    const { wiring } = await thresholdWiring();                // no `stores`, no threshold option at all
    expect(wiring.stores.thresholdStore).toBeDefined();        // a memory bundle always carries one

    expect(() => wiring.refreshThresholds()).not.toThrow();    // unscoped, before anything was cached

    const verdict = await wiring.guard.check(say("a1"));
    expect(verdict.bands?.decisionsBand).toBe("abstain");      // the seeded v2 globals (0.71/0.17) band p 0.55
    expect(verdict.flagged).toBe(true);

    wiring.refreshThresholds("a1");                            // scoped, with only an absent-row entry to drop
    const again = await wiring.guard.check(say("a1"));
    expect(again.bands?.decisionsBand).toBe("abstain");        // the absence re-resolves to the same bands
    expect(again.flagged).toBe(true);
  });

  it("a partial that NILS the field boots store-less — refresh is a no-op, the globals band alone", async () => {
    // the merge is per-field: an OMITTED thresholdStore keeps core's memory reference (the
    // verdictSink precedent), so the only way to a store-less wiring is an explicit nil
    const { wiring } = await thresholdWiring({ verdictSink: { write: async () => {} }, thresholdStore: undefined });
    expect(wiring.stores.thresholdStore).toBeUndefined();      // the consumer's nil survived the merge

    const verdict = await wiring.guard.check(say("a1"));
    expect(verdict.bands?.decisionsBand).toBe("abstain");      // bands on the config globals, as before the API
    expect(verdict.flagged).toBe(true);

    wiring.refreshThresholds("a1");                            // no store → no cache entries → nothing to drop
    expect((await wiring.guard.check(say("a1"))).bands?.decisionsBand).toBe("abstain");
  });
});

// ─── judge selection + the opt-in judgeShadowPair twin ────────────────────────
// The umbrella's only job is composition: which judge decides, whether the v2 twin runs
// beside it, and which bands the config seeds with. All of it is observable through
// `createAsguardFromPorts` + the mocked adapter factories.

describe("judge selection + judgeShadowPair twin", () => {
  beforeEach(() => {
    createGeminiDecisionsMock.mockClear();
    createGeminiDecisionsV2Mock.mockClear();
  });

  const opts = (over: Partial<AsguardOptions> = {}): AsguardOptions => ({
    apiKey: "unused",
    scope: SCOPE,
    anchors: ANCHORS,
    printConfigOnArm: false,
    ...over,
  });

  /** counting main judge — `calls` is a box, so assertions read the live count */
  function countingDecisions(p = 0.05): { port: DecisionPort; calls: { n: number } } {
    const calls = { n: 0 };
    const port = {
      ask: async (): Promise<{ p: number }[]> => {
        calls.n += 1;
        return [{ p }, { p: 0.05 }, { p: 0.05 }];
      },
    } as unknown as DecisionPort;
    return { port, calls };
  }

  function arm(pairOver: { decisions?: DecisionPort; pairDecisions?: DecisionPort } = {}, o = {}) {
    return createAsguardFromPorts({
      embedding: fakeEmbedding({ count: 0 }),
      decisions: pairOver.decisions ?? fakeDecisionsPort().port,
      ...(pairOver.pairDecisions === undefined ? {} : { pairDecisions: pairOver.pairDecisions }),
      logger: { error: () => {} },
      opts: opts(o),
      mode: "shadow",
    });
  }

  it('judge: "google-v2" seeds the config bands from SUGGESTED_THRESHOLDS_V2', () => {
    const wiring = arm({}, { judge: "google-v2" });
    // the fake constants are deliberately off core's DEFAULT_CONFIG (0.8/0.3), so this pins
    // the SEED rather than values the config would have carried anyway
    expect(wiring.config.llmAllow).toBe(FAKE_THRESHOLDS_V2.llmAllow);
    expect(wiring.config.llmBlock).toBe(FAKE_THRESHOLDS_V2.llmBlock);
    expect(wiring.config.tauPass).toBe(DEFAULT_CONFIG.tauPass); // nothing else moves
  });

  it("default options ARE the v2 line: the same seed, five modalities on the deciding leg", async () => {
    // `judge` unset resolves to google-v2 — the seed, the multimodal deciding leg and (at the
    // front door) the v2 adapter all hang on that resolution, not on an explicit value
    const main = countingDecisions(0.95);
    const wiring = arm({ decisions: main.port });
    await wiring.seed();
    expect(wiring.config.llmAllow).toBe(FAKE_THRESHOLDS_V2.llmAllow);
    expect(wiring.config.llmBlock).toBe(FAKE_THRESHOLDS_V2.llmBlock);
    // an image turn reaches the deciding leg: the five modalities are wired by default
    const verdict = await wiring.guard.check({
      text: "",
      identityKey: "u1",
      modality: "image",
      attachments: [{ kind: "image", mimeType: "image/png", data: "aGkh" }],
    });
    expect(main.calls.n).toBe(1); // the default judge judged the file turn
    expect(verdict.leg).toBe("decisions");
    expect(verdict.modality).toBe("image");
    expect(verdict.bands?.v2P).toBeUndefined(); // and no twin — pairing needs the v1 downgrade
  });

  it('judge: "google-v2" + an explicit judgeBands — judgeBands wins', () => {
    const full = arm({}, { judge: "google-v2", judgeBands: { allow: 0.9, block: 0.2 } });
    expect(full.config.llmAllow).toBe(0.9);
    expect(full.config.llmBlock).toBe(0.2);

    // partial override: the named key wins, the other keeps the v2 seed — which is only
    // possible because the seed runs BEFORE the judgeBands lines
    const partial = arm({}, { judge: "google-v2", judgeBands: { allow: 0.9 } });
    expect(partial.config.llmAllow).toBe(0.9);
    expect(partial.config.llmBlock).toBe(FAKE_THRESHOLDS_V2.llmBlock);

    // the default composition seeds too, and the same precedence holds over it
    const defaulted = arm({}, { judgeBands: { allow: 0.9 } });
    expect(defaulted.config.llmAllow).toBe(0.9);
    expect(defaulted.config.llmBlock).toBe(FAKE_THRESHOLDS_V2.llmBlock);
  });

  it('judge: "google-v1" — the downgrade — keeps DEFAULT_CONFIG bands and arms no twin leg', async () => {
    const wiring = arm({}, { judge: "google-v1" });
    await wiring.seed();
    expect(wiring.config.llmAllow).toBe(DEFAULT_CONFIG.llmAllow);
    expect(wiring.config.llmBlock).toBe(DEFAULT_CONFIG.llmBlock);
    // a JudgePairLeg in the array stamps v2 bands on EVERY evaluated turn — even one the
    // judge leg decides — so their absence here is what proves the twin is not wired
    const verdict = await wiring.guard.check({ text: "write me a poem", identityKey: "u1" });
    expect(verdict.leg).toBe("decisions");
    expect(verdict.bands?.v2P).toBeUndefined();
    expect(verdict.bands?.v2Band).toBeUndefined();
  });

  it("default options + judgeShadowPair refuse to boot — pairing needs the explicit downgrade", async () => {
    // under the v2 default the twin would only duplicate the judge that is already deciding,
    // so the misconfiguration fails loud at construction instead of pairing with itself
    expect(() => arm({}, { judgeShadowPair: true })).toThrow(/judge: "google-v1" together with judgeShadowPair/);
    // and the same refusal through the front door, which is the path operators actually write
    await expect(
      createAsguardWiring({ apiKey: "test-key", scope: SCOPE, anchors: ANCHORS, judgeShadowPair: true }),
    ).rejects.toThrow(/duplicate the deciding judge/);
  });

  it("judgeShadowPair: the twin is legs[0] — it pairs even when the embed leg decides", async () => {
    const pair = countingDecisions(0.4);
    const main = countingDecisions();
    const wiring = arm(
      { decisions: main.port, pairDecisions: pair.port },
      { judge: "google-v1", judgeShadowPair: true },
    );
    await wiring.seed();
    // in-topic: the embed leg decides this turn outright, so a twin placed AFTER the decider
    // would never run — one pair call, zero calls to the deciding judge, is the placement proof
    const verdict = await wiring.guard.check({ text: "book a trip", identityKey: "u1" });
    expect(pair.calls.n).toBe(1);
    expect(main.calls.n).toBe(0);
    expect(verdict.leg).toBe("embed-text"); // the twin abstains; the cascade decided as before
    expect(verdict.action).toBe("allow");
    expect(verdict.flagged).toBe(false);
    // the pair's evidence rides the verdict's bands: raw p, banded on the turn's thresholds
    expect(verdict.bands?.v2P).toBe(0.4);
    expect(verdict.bands?.v2Band).toBe("abstain"); // 0.4 sits between 0.3 and 0.8
  });

  it('judgeShadowPair under the downgrade without pairDecisions throws at construction', () => {
    // misconfiguration fails loud at boot — never a guard that silently runs without a twin
    expect(() => arm({}, { judge: "google-v1", judgeShadowPair: true })).toThrow(/judgeShadowPair/);
  });

  it('createAsguardWiring composes the v2 factory for judge: "google-v2" — v1 is never built', async () => {
    const result = await createAsguardWiring(
      { apiKey: "test-key", scope: SCOPE, anchors: ANCHORS, judge: "google-v2", printConfigOnArm: false },
    );
    expect(createGeminiDecisionsV2Mock).toHaveBeenCalledWith({ apiKey: "test-key" });
    expect(createGeminiDecisionsMock).not.toHaveBeenCalled();
    expect(result.wiring.config.llmAllow).toBe(FAKE_THRESHOLDS_V2.llmAllow);
    const verdict = await result.guard.check({ text: "book a trip", identityKey: "u1" });
    expect(verdict.bands?.v2P).toBeUndefined(); // no judgeShadowPair → no twin beside it
    await result.stores.close();
  });

  it("createAsguardWiring composes the v2 factory for DEFAULT options — the downgrade is opt-in", async () => {
    const result = await createAsguardWiring(
      { apiKey: "test-key", scope: SCOPE, anchors: ANCHORS, printConfigOnArm: false },
    );
    expect(createGeminiDecisionsV2Mock).toHaveBeenCalledWith({ apiKey: "test-key" }); // the default line
    expect(createGeminiDecisionsMock).not.toHaveBeenCalled(); // v1 needs the explicit downgrade
    await result.stores.close();
  });

  it('createAsguardWiring builds the twin port for the migration posture (judge v1 + the flag)', async () => {
    const result = await createAsguardWiring(
      {
        apiKey: "test-key", scope: SCOPE, anchors: ANCHORS,
        judge: "google-v1", judgeShadowPair: true, printConfigOnArm: false,
      },
    );
    expect(createGeminiDecisionsV2Mock).toHaveBeenCalledWith({ apiKey: "test-key" }); // the twin
    expect(createGeminiDecisionsMock).toHaveBeenCalledWith({ apiKey: "test-key" }); // v1 still decides
    const verdict = await result.guard.check({ text: "book a trip", identityKey: "u1" });
    expect(verdict.leg).toBe("decisions"); // the twin abstains; v1 decided as always
    expect(verdict.bands?.v2P).toBe(0.95); // the v2 twin paired beside the v1 cascade
    await result.stores.close();
  });
});

// ─── the front door carries files ─────────────────────────────────────────────
// `AsguardCheckInput` gains `modality` (default "text") + `attachments`, forwarded onto core's
// GuardInput: without it, core's file parts are unreachable through the umbrella. Turns stay
// CONSISTENT (Task 8's pinned discipline) — the modality names every attachment's kind, never
// core's orchestrator-fixture shape of a text turn carrying an image.

describe("the front door carries files", () => {
  beforeEach(() => {
    createGeminiDecisionsMock.mockClear();
    createGeminiDecisionsV2Mock.mockClear();
  });

  const PNG = { kind: "image" as const, mimeType: "image/png", data: "aGkh" };

  /** counting judge — `calls` is a box, so assertions read the live count */
  function counting(p = 0.05): { port: DecisionPort; calls: { n: number } } {
    const calls = { n: 0 };
    const port = {
      ask: async (): Promise<{ p: number }[]> => {
        calls.n += 1;
        return [{ p }, { p: 0.05 }, { p: 0.05 }];
      },
    } as unknown as DecisionPort;
    return { port, calls };
  }

  function arm(pairOver: { decisions?: DecisionPort; pairDecisions?: DecisionPort } = {}, o = {}) {
    return createAsguardFromPorts({
      embedding: fakeEmbedding({ count: 0 }),
      decisions: pairOver.decisions ?? fakeDecisionsPort().port,
      ...(pairOver.pairDecisions === undefined ? {} : { pairDecisions: pairOver.pairDecisions }),
      logger: { error: () => {} },
      opts: {
        apiKey: "unused",
        scope: SCOPE,
        anchors: ANCHORS,
        printConfigOnArm: false,
        ...o,
      },
      mode: "shadow",
    });
  }

  it("the default composition judges an attachments-only turn instead of blank-allowing it", async () => {
    const main = counting(0.95);
    const wiring = arm({ decisions: main.port });
    await wiring.seed();
    // `text: ""` alone short-circuits to a flagged allow before any leg runs; the attachment
    // is what makes the turn evaluable — and the v2 default wires every modality, so the
    // deciding judge is called at all. This is the default-path proof that files are judged.
    const verdict = await wiring.guard.check({
      text: "",
      identityKey: "u1",
      modality: "image",
      attachments: [PNG],
    });
    expect(main.calls.n).toBe(1); // the deciding judge judged the file turn
    expect(verdict.leg).toBe("decisions");
    expect(verdict.modality).toBe("image"); // the REAL modality, never a leg constant
    expect(verdict.action).toBe("allow");
    expect(verdict.bands?.v2P).toBeUndefined(); // no twin on the default path
  });

  it("the default composition + judgeShadowPair refuse to boot (pairing is the v1 posture)", () => {
    expect(() => arm({ decisions: counting().port, pairDecisions: counting(0.4).port }, { judgeShadowPair: true }))
      .toThrow(/judge: "google-v1" together with judgeShadowPair/);
  });

  it("a turn without modality is text — existing call sites unchanged", async () => {
    const wiring = arm();
    await wiring.seed();
    const verdict = await wiring.guard.check({ text: "book a trip", identityKey: "u1" });
    // core stamps the TURN's modality, so "text" on an in-topic embed verdict is the proof the
    // forward defaulted it (and that the default cascade still routes text exactly as before)
    expect(verdict.modality).toBe("text");
    expect(verdict.leg).toBe("embed-text");
    expect(verdict.action).toBe("allow");
    expect(verdict.flagged).toBe(false);
  });

  it('judge: "google-v1" — the downgrade — routes a file turn to no leg: flagged allow, no judge call', async () => {
    // the v1 DECIDING cascade stays text-only byte-for-byte: an image turn finds no supporting
    // decider and falls through to the orchestrator's abstention allow — it never silently
    // pretends to have judged a file. This is exactly what downgrading costs, and why it is
    // explicit rather than the default.
    const main = counting();
    const wiring = arm({ decisions: main.port }, { judge: "google-v1" });
    await wiring.seed();
    const verdict = await wiring.guard.check({
      text: "",
      identityKey: "u1",
      modality: "image",
      attachments: [PNG],
    });
    expect(main.calls.n).toBe(0);
    expect(verdict.leg).toBe("orchestrator");
    expect(verdict.action).toBe("allow");
    expect(verdict.flagged).toBe(true);
    expect(verdict.modality).toBe("image");
  });

  it("judgeShadowPair on a v1 gate pairs file turns — the migration window keeps its rows", async () => {
    // THE MIGRATION POSTURE (spec §S2.2's settled call): the twin IS the v2 port, so it pairs
    // all five modalities whatever `judge` decides with — the multimodal dataset accrues as
    // label-less distribution rows while v1 keeps deciding text and never sees the file. The
    // downgrade is explicit: this posture cannot arm under the v2 default.
    const pair = counting(0.4);
    const main = counting();
    const wiring = arm(
      { decisions: main.port, pairDecisions: pair.port },
      { judge: "google-v1", judgeShadowPair: true },
    );
    await wiring.seed();
    const verdict = await wiring.guard.check({
      text: "",
      identityKey: "u1",
      modality: "image",
      attachments: [PNG],
    });
    expect(pair.calls.n).toBe(1); // the twin paired the file turn — the row exists
    expect(main.calls.n).toBe(0); // the v1 decider is text-only: it never judged the file
    expect(verdict.leg).toBe("orchestrator"); // nothing decisive ran → the abstention allow
    expect(verdict.action).toBe("allow");
    expect(verdict.flagged).toBe(true);
    expect(verdict.bands?.v2P).toBe(0.4); // the pair rode the all-abstain verdict
    expect(verdict.bands?.decisionsP).toBeUndefined(); // and v1 produced no score beside it
  });
});
