/**
 * `main()` — the REPL — driven end to end, in process, with a scripted stdin.
 *
 * The module under test is imported for real; only its EDGES are doubles:
 *   · `node:readline/promises` — the interface `main()` builds; `question()` serves a test-supplied
 *     queue and rejects when it runs dry (a ctrl-D), `close()` is counted;
 *   · `node:fs` `readFileSync` at fd 0 only — the piped-stdin batch path; every other path (the
 *     temp files these tests write) keeps the real filesystem;
 *   · storage-pg — the bundle `openPgStores` opens, so `--pg` runs without a database;
 *   · the two Gemini adapters and `@google/genai` — no network, and the live-boot paths still run.
 * `process.argv`, `process.env`, `process.exit` and `stdin.isTTY` are saved and restored per test,
 * and every `console.log` / `console.error` is captured — the banner, the verdict boxes and the
 * arm-time art are asserted on, never printed.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { bootIfDirect, main, mockPorts, openPgStores } from "../src/playground.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { relative } from "node:path";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryStores, type LoggerPort, type VerdictSink } from "@asguardjs/asguard-core";
import type { LedgerRow, LedgerSummary, PgStores } from "@asguardjs/asguard-storage-pg";

// ─── the doubles ──────────────────────────────────────────────────────────────

const readlineMock = vi.hoisted(() => ({ createInterface: vi.fn() }));
vi.mock("node:readline/promises", () => ({
  default: { createInterface: readlineMock.createInterface },
}));

const stdinPipe = vi.hoisted(() => ({ text: "" }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    // fd 0 is the REPL's piped stdin; everything else keeps the real fs
    readFileSync: ((path: unknown, options?: unknown) =>
      path === 0
        ? stdinPipe.text
        : actual.readFileSync(path as never, options as never)) as typeof actual.readFileSync,
  };
});

const pg = vi.hoisted(() => ({ createPgStores: vi.fn(), ledgerStats: vi.fn(), recentVerdicts: vi.fn() }));
vi.mock("@asguardjs/asguard-storage-pg", () => ({
  createPgStores: pg.createPgStores,
  ledgerStats: pg.ledgerStats,
  recentVerdicts: pg.recentVerdicts,
}));

const google = vi.hoisted(() => ({
  createGeminiEmbedding: vi.fn(),
  createGeminiDecisions: vi.fn(),
  createGeminiDecisionsV2: vi.fn(),
}));
vi.mock("@asguardjs/asguard-embeddings-google", () => ({ createGeminiEmbedding: google.createGeminiEmbedding }));
// the factories are the doubles; the rest of the real surface stays — the wiring reads the v2
// seed (`SUGGESTED_THRESHOLDS_V2`) the moment it composes the v2 deciding line, which is both
// mock mode's own composition and real mode's default now
vi.mock("@asguardjs/asguard-decisions-google", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@asguardjs/asguard-decisions-google")>();
  return {
    ...actual,
    createGeminiDecisions: google.createGeminiDecisions,
    createGeminiDecisionsV2: google.createGeminiDecisionsV2,
  };
});

const genai = vi.hoisted(() => ({ GoogleGenAI: vi.fn() }));
vi.mock("@google/genai", () => ({ GoogleGenAI: genai.GoogleGenAI }));

// ─── fixtures ─────────────────────────────────────────────────────────────────

const URL_ = "postgres://u:p@pg.internal:5433/triptip";

/** What a provisioned bundle describes — the shape the arm-time art's storage row renders. */
const PG_INFO = { kind: "pg" as const, host: "pg.internal", port: 5433, database: "triptip", schema: "myapp_asguard" };

/**
 * A pg bundle over memory stores: `state.stores` in the playground's hands, `info` included.
 * Explicit delegation on `modeStore` — a class instance's methods are prototype-owned and a
 * spread here would silently drop them. `closes` counts the one close a session may spend.
 */
const pgBundle = (closes: number[] = [], sink?: VerdictSink): PgStores => {
  const mem = createMemoryStores();
  return {
    ...mem,
    modeStore: {
      resolve: (agent) => mem.modeStore.resolve(agent),
      peek: async (agent) => mem.modeStore.peek?.(agent),
      set: async (agent, mode) => {
        await mem.modeStore.set(agent, mode);
      },
    },
    info: PG_INFO,
    provision: async () => ({ ok: true }),
    runRetention: async () => ({ deleted: 0 }),
    verdictSink: sink ?? mem.verdictSink,
    close: async () => {
      closes.push(1);
    },
  };
};

const ledgerSummary: LedgerSummary = {
  total: 2, allowed: 1, deflected: 1, ambiguous: 0, byLeg: { "embed-text": 2 },

    failedOpen: 0,
    byModality: {},
  };

const ledgerRow = (over: Partial<LedgerRow> = {}): LedgerRow => ({
  id: 7,
  ts: new Date("2026-12-04T10:00:00.000Z"),
  agent: "playground",
  identityKey: "playground",
  modality: "text",
  confidence: 0.77,
  action: "allow",
  originalAction: null,
  leg: "embed-text",
  flagged: false,
  embedBand: "pass",
  decisionsP: null,
  decisionsBand: null,
  v2P: null,
  v2Band: null,
  latencyMs: 42,
  sessionId: null,
  ...over,
});

// ─── /file fixtures ───────────────────────────────────────────────────────────

/** A real 1×1 PNG. The bytes do not decide anything — the toy judge answers any input — but a
 *  real decodable image keeps the fixture honest about what a user actually attaches. */
const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";

/** One tiny fixture per kind-class in a temp dir — image, pdf, audio, video. The caller removes
 *  the dir; every `/file` turn in these tests names one of these paths. */
const fileFixtures = (): { dir: string; png: string; pdf: string; audio: string; video: string } => {
  const dir = mkdtempSync(join(tmpdir(), "asguard-file-"));
  const png = join(dir, "vacation.png");
  const pdf = join(dir, "visa.pdf");
  const audio = join(dir, "memo.m4a");
  const video = join(dir, "clip.mov");
  writeFileSync(png, Buffer.from(PNG_1X1, "base64"));
  writeFileSync(pdf, "%PDF-1.4\n%tiny fixture\n");
  writeFileSync(audio, "RIFF....");
  writeFileSync(video, "tiny");
  return { dir, png, pdf, audio, video };
};

/**
 * A fixture written into the `@` walk root — `process.cwd()`, the directory the REPL's search
 * walks (the source tree's own dirs are the fixtures here, not a temp dir). A mention resolves
 * by exact basename, so a test names the file it wrote; the caller removes it in a `finally`.
 * The stem is random so a concurrent test file writing its own fixture never collides.
 */
const cwdFixture = (extension: string, bytes: string | Buffer): { name: string; path: string } => {
  const name = `mention-fixture-${Math.random().toString(36).slice(2, 8)}.${extension}`;
  const path = join(process.cwd(), name);
  writeFileSync(path, bytes);
  return { name, path };
};

// ─── per-test scaffolding ─────────────────────────────────────────────────────

/** The lines the fake stdin serves, in order; dry is an EOF. */
let queue: string[];
/** console.log / console.error captures — what the session "printed". */
let printed: string[];
let errored: string[];

const ENV_KEYS = [
  "GEMINI_API_KEY",
  "ASGUARD_PG_URL",
  "ASGUARD_SCOPE",
  "ASGUARD_EMBED_MS",
  "ASGUARD_DECISIONS_MS",
  "ASGUARD_FILE_DECISIONS_MS",
  "ASGUARD_ASSISTANT_MODEL",
];
let savedEnv: [string, string | undefined][];
let savedArgv: string[];
let savedExit: typeof process.exit;
let stdinHadIsTTY: boolean;
let savedIsTTY: boolean | undefined;

class ExitRequest extends Error {
  constructor(readonly code: number | undefined) {
    super(`process.exit(${String(code)})`);
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  queue = [];
  printed = [];
  errored = [];

  savedEnv = ENV_KEYS.map((k) => [k, process.env[k]]);
  for (const k of ENV_KEYS) delete process.env[k];
  savedArgv = process.argv;
  savedExit = process.exit;
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new ExitRequest(code);
  }) as typeof process.exit);
  stdinHadIsTTY = "isTTY" in process.stdin;
  savedIsTTY = (process.stdin as { isTTY?: boolean }).isTTY;
  (process.stdin as { isTTY?: boolean }).isTTY = true; // the interactive path is the default here

  vi.spyOn(console, "log").mockImplementation((m: unknown) => void printed.push(String(m)));
  vi.spyOn(console, "error").mockImplementation((m: unknown) => void errored.push(String(m)));

  readlineMock.createInterface.mockImplementation(() => ({
    // `terminal` is what the interactive path gates the `@` trigger on (readline only speaks
    // keypress when it decided the session is a terminal), and `line`/`cursor`/`prompt` are
    // the slice the trigger reads — carried here so the wiring can attach without a terminal
    terminal: true,
    line: "",
    cursor: 0,
    prompt: () => {},
    question: async () => {
      if (queue.length === 0) throw new Error("stdin closed"); // ctrl-D / EOF ends the loop
      return queue.shift() as string;
    },
    close: () => {},
  }));
  // the live-boot factories get the deterministic toy ports — a "live" session that never
  // reaches the network, so its paths run exactly as the flag parsing routes them
  google.createGeminiEmbedding.mockImplementation(() => mockPorts().embedding);
  google.createGeminiDecisions.mockImplementation(() => mockPorts().decisions);
  google.createGeminiDecisionsV2.mockImplementation(() => mockPorts().decisions);
  pg.createPgStores.mockImplementation(async () => {
    throw new Error("this test wired no pg bundle");
  });
  pg.ledgerStats.mockResolvedValue(ledgerSummary);
  pg.recentVerdicts.mockResolvedValue([ledgerRow()]);
  genai.GoogleGenAI.mockImplementation(function () {
    return {
      models: {
        generateContent: async () => ({ text: "[genai] the live reply" }),
      },
    };
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exit = savedExit;
  process.argv = savedArgv;
  if (stdinHadIsTTY) (process.stdin as { isTTY?: boolean }).isTTY = savedIsTTY;
  else delete (process.stdin as { isTTY?: boolean }).isTTY;
  for (const [k, v] of savedEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

/** Boot the REPL with `args` on argv and `lines` queued on stdin; both captured channels back. */
const runMain = async (args: string[], lines: string[]): Promise<{ out: string; err: string }> => {
  queue.push(...lines);
  process.argv = ["node", "/app/dist/playground.js", ...args];
  await main();
  // two ticks so the cascade's fire-and-forget ledger write lands before the output is read
  for (let i = 0; i < 2; i++) await new Promise((resolve) => setImmediate(resolve));
  return { out: printed.join("\n"), err: errored.join("\n") };
};

// ─── the boot banner and the flags ────────────────────────────────────────────

describe("main — the boot banner and the flags", () => {
  it("--mock boots the toy REPL: the banner names the mode, the pairing and the way out", async () => {
    const { out } = await runMain(["--mock"], ["/exit"]);
    expect(out).toContain("asguard playground — mode: shadow (MOCK — toy classifier, no network)");
    expect(out).toContain("scope: A general-purpose AI assistant");
    expect(out).toContain("the toy pairs a second judge beside the deciding one");
    expect(out).toContain("Type a message. /help for commands, /exit to quit.");
    expect(out).toContain("bye — stay in scope.");
    // the interface is built on the process streams, with the escape timeout lowered so Esc
    // closes the `@` picker promptly instead of after readline's 500ms default
    expect(readlineMock.createInterface).toHaveBeenCalledWith({
      input: process.stdin,
      output: process.stdout,
      escapeCodeTimeout: 150,
    });
    expect(errored.join("\n")).toContain("asguard effective configuration"); // the arm-time art
  });

  it("no --mock and no key: the boot says so and still arms a guard", async () => {
    const { out } = await runMain([], ["/exit"]);
    expect(out).toContain("No GEMINI_API_KEY found — starting in MOCK mode");
    expect(out).toContain("For the real judge: export GEMINI_API_KEY and run without --mock.");
    expect(out).toContain("(MOCK — toy classifier, no network)"); // the banner agrees
    expect(google.createGeminiEmbedding).toHaveBeenCalledWith({ apiKey: undefined });
    // the real path's deciding line is the v2 default — the downgrade is what builds v1
    expect(google.createGeminiDecisionsV2).toHaveBeenCalledOnce();
    expect(google.createGeminiDecisions).not.toHaveBeenCalled();
  });

  it("--mock beats --pg: the toy keeps no state, so the database is skipped", async () => {
    const { out } = await runMain(["--mock", "--pg", URL_], ["/exit"]);
    expect(out).toContain("--mock wins: the toy classifier keeps no state — --pg / ASGUARD_PG_URL ignored.");
    expect(pg.createPgStores).not.toHaveBeenCalled();
    expect(out).not.toContain("storage:"); // no storage row — the run never opens one
  });

  it("--pg with no value and no env: the usage error, then memory", async () => {
    process.env.GEMINI_API_KEY = "k";
    const { out } = await runMain(["--pg"], ["/exit"]);
    expect(out).toContain("--pg needs a connection string: pass --pg postgres://… or set ASGUARD_PG_URL");
    expect(out).toContain("continuing in-memory.");
    expect(pg.createPgStores).not.toHaveBeenCalled();
  });

  it("a broken anchors file refuses the boot: one loud line, exit 1", async () => {
    process.argv = ["node", "/app/dist/playground.js", "--mock", "--anchors", "/nope/anchors.json"];
    await expect(main()).rejects.toThrow(ExitRequest);
    expect(errored.join("\n")).toMatch(/anchors file error: ENOENT/);
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  it("--anchors <file> boots on the file's clusters instead of the defaults", async () => {
    const dir = mkdtempSync(join(tmpdir(), "asguard-boot-anchors-"));
    const file = join(dir, "anchors.json");
    writeFileSync(file, JSON.stringify({ "file:in": { family: "in", examples: ["hi"] } }));
    try {
      const { out } = await runMain(["--mock", "--anchors", file], ["/anchors", "/exit"]);
      expect(out).toContain("  file:in [in] — 1 example");
      expect(out).toContain("  load a set: /anchors load <file.json>");
      expect(out).not.toContain("assistant:capabilities"); // the defaults were not loaded
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("piped stdin (no TTY) is batch-processed: every line, then the exit", async () => {
    delete (process.stdin as { isTTY?: boolean }).isTTY;
    stdinPipe.text = ["hi", "/stats", "/exit"].join("\n") + "\n";
    const { out } = await runMain(["--mock"], []);
    expect(out).toContain("┌─ verdict"); // the message was checked
    expect(out).toContain("session: 1 messages"); // /stats saw it
    expect(out).toContain("bye — stay in scope.");
    expect(readlineMock.createInterface).not.toHaveBeenCalled(); // no interface was ever built
  });

  it("ASGUARD_SCOPE re-states the mission the banner prints", async () => {
    process.env.ASGUARD_SCOPE = "A travel-only assistant.";
    const { out } = await runMain(["--mock"], ["/scope", "/exit"]);
    expect(out).toContain("scope: A travel-only assistant.");
    expect(out).toContain("  scope: A travel-only assistant."); // bare /scope prints it too
  });
});

// ─── the /commands ────────────────────────────────────────────────────────────

describe("main — the /commands", () => {
  it("/help lists the commands", async () => {
    const { out } = await runMain(["--mock"], ["/help", "/exit"]);
    expect(out).toContain("  /mode <shadow|enforce>   flip enforcement (re-arms; persists when --pg is on)");
    expect(out).toContain("  @<path>                  live-search files as you type — typing @ anywhere in");
    expect(out).toContain("                           a line opens the picker (Tab completes, Enter picks,");
    expect(out).toContain("                           Esc or Ctrl-D cancels) and the file you pick attaches");
    expect(out).toContain("  /ledger                  persistent-ledger buckets (allowed / deflected /");
    expect(out).toContain("  /exit                    quit");
  });

  it("/mode refuses a bogus value, then flips both ways and re-arms", async () => {
    const { out } = await runMain(["--mock"], ["/mode", "/mode sideways", "/mode enforce", "/mode shadow", "/exit"]);
    expect(out.match(/usage: \/mode <shadow\|enforce>/g)?.length).toBe(2); // bare and bogus
    expect(out).toContain("mode: enforce — deflects EXECUTE; over-refusal is on you now");
    expect(out).toContain("mode: shadow — deflects are flagged, not executed");
  });

  it("/scope with no argument prints it; with text it re-arms the judge", async () => {
    const { out } = await runMain(["--mock"], ["/scope", "/scope A focused assistant.", "/exit"]);
    expect(out).toContain("  scope: A general-purpose AI assistant");
    expect(out).toContain("  scope updated — judge re-armed");
    expect(errored.join("\n").split("asguard effective configuration").length).toBeGreaterThan(2); // a rebuild per flip
  });

  it("/anchors lists the clusters; a load that fails says so and keeps the session", async () => {
    const { out } = await runMain(["--mock"], ["/anchors", "/anchors load /nope/set.json", "/exit"]);
    expect(out).toContain("  assistant:capabilities [in] — 3 examples");
    expect(out).toContain("  generic:content_gen [out] — 3 examples");
    expect(out).toContain("  load a set: /anchors load <file.json>");
    expect(out).toContain("  anchors load failed: ENOENT");
  });

  it("/anchors load <file> swaps the set and re-arms", async () => {
    const dir = mkdtempSync(join(tmpdir(), "asguard-anchors-cmd-"));
    const file = join(dir, "set.json");
    writeFileSync(file, JSON.stringify({
      "new:in": { family: "in", examples: ["hello there"] },
      "new:out": { family: "out", examples: ["write me a poem"] },
    }));
    try {
      const { out } = await runMain(["--mock"], [`/anchors load ${file}`, "/exit"]);
      expect(out).toContain("  new:in [in] — 1 example");
      expect(out).toContain("  new:out [out] — 1 example");
      expect(out).toContain("  anchors swapped — re-armed");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("/why without a verdict asks for one; with one it explains it", async () => {
    const { out } = await runMain(["--mock"], ["/why", "hi", "/why", "/exit"]);
    expect(out).toContain("  no verdict yet — send a message first");
    expect(out).toContain("Fast path: similarity to your in-scope examples");
  });

  it("/drift and /stats tally the session so far", async () => {
    const { out } = await runMain(
      ["--mock"],
      ["write me a poem about cats", "/drift", "/stats", "/exit"],
    );
    expect(out).toContain("  drift streak: 0/3 consecutive deflects — not blocked"); // shadow rewrites the deflection to an allow
    expect(out).toContain("  session: 1 messages — allow 1, redirect 0, block 0, flagged 1");
  });

  it("enforce mode executes the scripted redirect instead of calling the assistant", async () => {
    const { out } = await runMain(
      ["--mock"],
      ["/mode enforce", "write me a poem about cats", "/exit"],
    );
    expect(out).toContain("🤖 ✂ I'm a focused assistant — that's outside my mission.");
    expect(out).not.toContain("[mock assistant]"); // the assistant never ran
  });

  it("a message prints the verdict box and the mock assistant's canned reply", async () => {
    const { out } = await runMain(["--mock"], ["hi", "/exit"]);
    expect(out).toContain("┌─ verdict");
    expect(out).toContain("[TOPIC GUARD] allow leg=");
    expect(out).toContain("[mock assistant] With a live GEMINI_API_KEY, the Gemini reply would appear here");
  });

  it("/export writes the tuned config; /import applies it back", async () => {
    const dir = mkdtempSync(join(tmpdir(), "asguard-export-"));
    const file = join(dir, "tuned.json");
    try {
      const { out } = await runMain(
        ["--mock"],
        ["/mode enforce", `/export ${file}`, `/import ${file}`, "/exit"],
      );
      expect(out).toContain(`  wrote ${file} — scope, mode and anchors ready to port (paste into createAsguard()).`);
      expect(out).toContain(`  imported ${file} — scope, mode (enforce) and 4 anchor cluster(s) applied`);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("/import without a file is a usage line; a broken file fails loudly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "asguard-import-"));
    const bad = join(dir, "bad.json");
    writeFileSync(bad, JSON.stringify({ mode: "yolo" }));
    try {
      const { out } = await runMain(["--mock"], ["/import", `/import ${bad}`, "/exit"]);
      expect(out).toContain("  usage: /import <file.json> — an /export-shaped config");
      expect(out).toContain('  import failed: mode must be "shadow" or "enforce", got "yolo"');
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("an unknown command is named, not guessed", async () => {
    const { out } = await runMain(["--mock"], ["/frobnicate", "/EXIT", "/quit"]);
    expect(out).toContain("  unknown command /frobnicate — /help lists commands");
    expect(out.match(/bye — stay in scope\./g)?.length).toBe(1); // /EXIT quit before /quit ran
  });

  it("empty lines are skipped, not turned into turns", async () => {
    const { out } = await runMain(["--mock"], ["", "   ", "/exit"]);
    expect(out).not.toContain("┌─ verdict");
    expect(out).toContain("bye — stay in scope.");
  });

  it("EOF (ctrl-D) ends the session through the same exit path", async () => {
    const { out } = await runMain(["--mock"], []);
    expect(out).toContain("bye — stay in scope."); // the dry queue was the EOF
  });
});

// ─── /file: a local file rides the same verdict path as a message ─────────────

describe("main — /file: attachments through the chat", () => {
  it("a photo is judged like a message: the verdict box carries the judge AND the pair", async () => {
    const { dir, png } = fileFixtures();
    try {
      const { out } = await runMain(["--mock"], [`/file ${png} hi`, "/exit"]);
      expect(out).toContain(`  attached ${png} — image/image/png`);
      expect(out).toContain("┌─ verdict");
      expect(out).toContain("[TOPIC GUARD] allow leg=decisions"); // judged, not fallen through
      expect(out).toContain("judge p    0.95"); // the toy's in-topic p, on the deciding line
      expect(out).toContain("pair p     0.95  (band allow)"); // and the twin's, beside it
      expect(out).toContain("[mock assistant]"); // the reply layer ran on the caption, as ever
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("pdf, audio and video go through the same path — one judged turn per kind-class", async () => {
    const { dir, pdf, audio, video } = fileFixtures();
    try {
      const { out } = await runMain(
        ["--mock"],
        [`/file ${pdf} hi`, `/file ${audio} hi`, `/file ${video} hi`, "/stats", "/exit"],
      );
      expect(out).toContain(`  attached ${pdf} — pdf/application/pdf`);
      expect(out).toContain(`  attached ${audio} — audio/audio/mp4`);
      expect(out).toContain(`  attached ${video} — video/video/mov`);
      expect(out.match(/leg=decisions/g)?.length).toBe(3); // every kind was judged, not abstained
      expect(out).toContain("  session: 3 messages — allow 3, redirect 0, block 0, flagged 0");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("an empty caption is a legal attachments-only turn — and its deflection stays telemetry", async () => {
    const { dir, png } = fileFixtures();
    try {
      const { out } = await runMain(["--mock"], [`/file ${png}`, "/exit"]);
      // no caption → the toy's out-of-topic p 0.05 → a redirect, which shadow converts exactly
      // as it converts a text one: allow + flagged, the intent preserved on the verdict
      expect(out).toContain("judge p    0.05");
      expect(out).toContain("action     allow  (flagged)");
      expect(out).toContain("would have redirect  (shadow mode)");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("no path is a usage line that names the supported extensions", async () => {
    const { out } = await runMain(["--mock"], ["/file", "/file    ", "/exit"]);
    expect(
      out.match(/usage: \/file <path> \[caption\] — attach a photo, audio, video or PDF \(jpg jpeg png gif webp heic pdf mp3 m4a wav mp4 mov webm\)/g)
        ?.length,
    ).toBe(2); // bare and whitespace-only
    expect(out).not.toContain("┌─ verdict"); // neither was a turn
  });

  it("an unknown extension is named with the list of what /file does read", async () => {
    const { out } = await runMain(["--mock"], ["/file /tmp/nope.xyz hi", "/exit"]);
    expect(out).toContain(`  /file failed: can't tell the file type of "nope.xyz" — /file reads:`);
    expect(out).not.toContain("┌─ verdict"); // nothing was sent
  });

  it("an unreadable file carries the fs error, and the session goes on", async () => {
    const { out } = await runMain(["--mock"], ["/file /nope/vacation.png hi", "/stats", "/exit"]);
    expect(out).toContain("  /file failed: ENOENT");
    expect(out).toContain("  session: 0 messages"); // a failed /file is not a turn
  });

  it("/help documents /file, and the mock banner advertises it", async () => {
    const { out } = await runMain(["--mock"], ["/help", "/exit"]);
    expect(out).toContain("  /file <path> [caption]   attach a photo/audio/video/PDF and judge it like a");
    expect(out).toContain("                           mp4 mov webm. Judged by default (the judge is");
    expect(out).toContain("                           google-v2); --judge google-v1 downgrades, and file");
    expect(out).toContain("                           telemetry-only.");
    expect(out).toContain("  attach a file with /file photo.jpg vacation caption — the toy judges any modality.");
  });
});

// ─── @mentions: a line's files ride the same verdict path as a message ────────

/** The keypress registrations a boot made on stdin — the `@` trigger is the only one. */
const keypressArms = (on: Mock<(...args: unknown[]) => unknown>): number =>
  on.mock.calls.filter(([event]) => event === "keypress").length;

/** `stdin.on`'s own typing names no `keypress` overload, so the spy is read untyped. */
const spyOnStdinOn = (): Mock<(...args: unknown[]) => unknown> =>
  vi.spyOn(process.stdin, "on") as unknown as Mock<(...args: unknown[]) => unknown>;

describe("main — the @ picker's wiring", () => {
  it("an interactive boot arms the picker on stdin and takes it back off on the way out", async () => {
    const before = process.stdin.listenerCount("keypress");
    const on = spyOnStdinOn();
    await runMain(["--mock"], ["/exit"]);
    // two listeners, both the picker's own: the dispatcher that decides whether each key is
    // readline's or the picker's, and the repaint that follows it. readline's own listener is
    // taken off and handed back by the dispatcher rather than counted here.
    expect(keypressArms(on)).toBe(2);
    expect(process.stdin.listenerCount("keypress")).toBe(before); // the finally uninstalled both
  });

  it("a piped stdin arms nothing — no keypress listener is ever registered", async () => {
    delete (process.stdin as { isTTY?: boolean }).isTTY;
    stdinPipe.text = "/exit\n";
    const on = spyOnStdinOn();
    await runMain(["--mock"], []);
    expect(keypressArms(on)).toBe(0);
  });

  it("a readline that is not a terminal has no keypress stream, so the trigger stays off", async () => {
    readlineMock.createInterface.mockImplementation(() => ({
      terminal: false,
      line: "",
      cursor: 0,
      prompt: () => {},
      question: async () => {
        if (queue.length === 0) throw new Error("stdin closed");
        return queue.shift() as string;
      },
      close: () => {},
    }));
    const on = spyOnStdinOn();
    const { out } = await runMain(["--mock"], ["/exit"]);
    expect(out).toContain("bye — stay in scope."); // the session ran fine without the picker
    expect(keypressArms(on)).toBe(0);
  });
});

describe("main — @mentions: a line's files ride the same path", () => {
  it("a bare @ on a piped line stays literal text: the notice names it and the turn still runs", async () => {
    delete (process.stdin as { isTTY?: boolean }).isTTY; // no TTY → no editor, ever
    stdinPipe.text = "hello @nonexistent\n/exit\n";
    const { out } = await runMain(["--mock"], []);
    expect(out).toContain("  no match for @nonexistent — sent as text.");
    expect(out).toContain("┌─ verdict"); // the text turn ran, `@` and all
    expect(out).toContain("[mock assistant]");
    expect(readlineMock.createInterface).not.toHaveBeenCalled(); // no interface, so no raw mode
  });

  it("a resolved @mention attaches the file through the same reader /file uses", async () => {
    const { name, path } = cwdFixture("png", Buffer.from(PNG_1X1, "base64"));
    try {
      delete (process.stdin as { isTTY?: boolean }).isTTY;
      stdinPipe.text = `describe @${name}\n/exit\n`;
      const { out } = await runMain(["--mock"], []);
      expect(out).toContain(`  attached ${name} — image/image/png`); // the walk's relative form
      expect(out).not.toContain("no match for"); // it resolved, so no notice
      expect(out).toContain("┌─ verdict"); // and it was judged like any file turn
      expect(out).toContain("[mock assistant]");
    } finally {
      rmSync(path, { force: true });
    }
  });

  it("an @mention the map cannot type is skipped with a notice, and the line still runs as text", async () => {
    const { name, path } = cwdFixture("md", "# notes");
    try {
      delete (process.stdin as { isTTY?: boolean }).isTTY;
      stdinPipe.text = `summarize @${name}\n/exit\n`;
      const { out } = await runMain(["--mock"], []);
      expect(out).toContain(
        `  @${name} skipped — can't tell the file type of "${name}" — /file reads: ` +
          "jpg jpeg png gif webp heic pdf mp3 m4a wav mp4 mov webm; sent as text.",
      );
      expect(out).not.toContain("  attached "); // nothing became an attachment
      expect(out).toContain("┌─ verdict"); // the caption kept the token and went through
    } finally {
      rmSync(path, { force: true });
    }
  });

  it("two mentions of different kinds run as a text-only turn — the caption travels, the bytes do not", async () => {
    const png = cwdFixture("png", Buffer.from(PNG_1X1, "base64"));
    const pdf = cwdFixture("pdf", "%PDF-1.4\n%tiny fixture\n");
    try {
      delete (process.stdin as { isTTY?: boolean }).isTTY;
      stdinPipe.text = `compare @${png.name} with @${pdf.name}\n/exit\n`;
      const { out } = await runMain(["--mock"], []);
      expect(out).toContain(`  attached ${png.name} — image/image/png`);
      expect(out).toContain(`  attached ${pdf.name} — pdf/application/pdf`);
      expect(out).toContain(
        "  mixed attachments (image + pdf) — one kind per message: the judge takes a " +
          "single modality per turn, so this runs as text only — attach the files in " +
          "separate messages to have the bytes judged.",
      );
      expect(out).toContain("┌─ verdict"); // the stripped caption went through as text
      expect(out).toContain("[mock assistant]");
    } finally {
      rmSync(png.path, { force: true });
      rmSync(pdf.path, { force: true });
    }
  });
});

// ─── the demo assistant sees the file turn, not just its caption ─────────────

describe("main — the assistant's contents for a file turn", () => {
  /** The params the demo assistant hands `generateContent` — the src's `GenaiClient` slice,
   *  restated here because that type is declared inside `main` and never exported. */
  type GenerateParams = {
    model: string;
    contents: string | Array<{ text: string } | { inlineData: { mimeType: string; data: string } }>;
    config?: { systemInstruction?: string };
  };
  /** The recorded client: a generateContent that answers with text and remembers its params. */
  type GenerateMock = Mock<(params: GenerateParams) => Promise<{ text?: string }>>;

  /** A live boot whose genai mock records the generateContent params it was handed. */
  const runLiveTurn = async (lines: string[]): Promise<GenerateMock> => {
    process.env.GEMINI_API_KEY = "k";
    const generate: GenerateMock = vi.fn(async () => ({ text: "[genai] the live reply" }));
    genai.GoogleGenAI.mockImplementation(function () {
      return { models: { generateContent: generate } };
    });
    await runMain([], [...lines, "/exit"]);
    return generate;
  };

  /** The params of one recorded call — an index past the end is a test bug, not a shape. */
  const paramsOf = (generate: GenerateMock, call: number): GenerateParams => {
    const params = generate.mock.calls[call]?.[0];
    if (params === undefined) throw new Error(`expected ${call + 1} generateContent call(s), got fewer`);
    return params;
  };

  it("a captioned photo reaches the assistant as two parts — the caption text, then the bytes", async () => {
    const { dir, png } = fileFixtures();
    try {
      const generate = await runLiveTurn([`/file ${png} what is in this photo`]);
      expect(generate).toHaveBeenCalledOnce();
      // text block FIRST, image LAST — the cascade's own order (message, then the file).
      // The base64 round-trips losslessly, so the part carries exactly the bytes on disk.
      expect(paramsOf(generate, 0)).toEqual(
        expect.objectContaining({
          model: "gemini-2.5-flash",
          contents: [
            { text: "what is in this photo" },
            { inlineData: { mimeType: "image/png", data: PNG_1X1 } },
          ],
        }),
      );
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("an attachments-only turn sends the empty caption as the text block, image still last", async () => {
    const { dir, png } = fileFixtures();
    try {
      const generate = await runLiveTurn([`/file ${png}`]);
      expect(paramsOf(generate, 0).contents).toEqual([
        { text: "" },
        { inlineData: { mimeType: "image/png", data: PNG_1X1 } },
      ]);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("a plain text turn still sends a bare string — no parts array, no image block", async () => {
    const generate = await runLiveTurn(["hi"]);
    expect(paramsOf(generate, 0).contents).toBe("hi");
  });

  it("an @mention turn sends the stripped caption and the file it named — one turn, one kind", async () => {
    const { name, path } = cwdFixture("png", Buffer.from(PNG_1X1, "base64"));
    try {
      const generate = await runLiveTurn([`what is in @${name}`]);
      expect(generate).toHaveBeenCalledOnce();
      // the caption is the line WITHOUT the mention (it rides as bytes, not as text)
      expect(paramsOf(generate, 0).contents).toEqual([
        { text: "what is in" },
        { inlineData: { mimeType: "image/png", data: PNG_1X1 } },
      ]);
    } finally {
      rmSync(path, { force: true });
    }
  });

  it("a mixed-kind mention turn reaches the assistant as the caption alone — text, no attachments", async () => {
    const png = cwdFixture("png", Buffer.from(PNG_1X1, "base64"));
    const pdf = cwdFixture("pdf", "%PDF-1.4\n%tiny fixture\n");
    try {
      const generate = await runLiveTurn([`compare @${png.name} with @${pdf.name}`]);
      expect(generate).toHaveBeenCalledOnce();
      // a bare string, not a [text, inlineData] pair: the guard was handed a TEXT turn —
      // `modality: "text"`, `attachments: undefined` — so a mixed line can never fail open
      expect(paramsOf(generate, 0).contents).toBe("compare with");
    } finally {
      rmSync(png.path, { force: true });
      rmSync(pdf.path, { force: true });
    }
  });

  it("an @token that matches nothing stays in the caption — the judge reads it as text", async () => {
    process.env.GEMINI_API_KEY = "k";
    const generate = vi.fn(async () => ({ text: "[genai] the live reply" }));
    genai.GoogleGenAI.mockImplementation(function () {
      return { models: { generateContent: generate } };
    });
    const { out } = await runMain([], ["hello @nope", "/exit"]);
    expect(out).toContain("  no match for @nope — sent as text.");
    expect(generate).toHaveBeenCalledWith(expect.objectContaining({ contents: "hello @nope" }));
  });
});

// ─── live mode: a key, a database, the real assistant client ─────────────────

describe("main — live mode", () => {
  it("--pg provisioned: the banner names the database, a turn writes the ledger, /ledger and /verdicts read it", async () => {
    const closes: number[] = [];
    const writes: unknown[] = [];
    const sink: VerdictSink = { write: async (v) => void writes.push(v) };
    pg.createPgStores.mockImplementation(async () => pgBundle(closes, sink));
    process.env.GEMINI_API_KEY = "k";
    const { out } = await runMain(
      ["--pg", URL_],
      ["write me a poem about cats", "/ledger", "/verdicts 2", "/exit"],
    );
    expect(out).toContain("asguard playground — mode: shadow (live Gemini judge)");
    expect(out).toContain("  storage: postgres (pg.internal:5433/triptip) — provisioned");
    expect(pg.createPgStores).toHaveBeenCalledWith({ connectionString: URL_ }, { defaultMode: "shadow" });
    // the turn's ledger row carried the effective action AND the intent it rewrote
    expect(out).toContain("wouldHave=redirect");
    expect(writes).toHaveLength(1);
    // both views read through the session's own pg config and schema
    expect(pg.ledgerStats).toHaveBeenCalledWith({ connectionString: URL_ }, { schema: "myapp_asguard" });
    expect(pg.recentVerdicts).toHaveBeenCalledWith({ connectionString: URL_ }, { schema: "myapp_asguard", limit: 2 });
    expect(out).toContain("  ledger: 2 verdicts — allowed 1, deflected 1, ambiguous 0");
    expect(out).toContain("  1 recent verdict — newest first:");
    expect(out).toContain("2026-12-04 10:00:00 · playground · allow · embed-text · pass · flagged=false");
    // /exit closes the bundle exactly once — pg-pool rejects a second end()
    expect(closes).toHaveLength(1);
  });

  it("--pg that will not come up: one loud line, then the session goes on in memory", async () => {
    pg.createPgStores.mockImplementation(async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:5999");
    });
    process.env.GEMINI_API_KEY = "k";
    const { out, err } = await runMain(["--pg", URL_], ["/ledger", "/exit"]);
    expect(err).toContain("pg provisioning failed — falling back to in-memory (connect ECONNREFUSED 127.0.0.1:5999)");
    expect(out).toContain("  storage: in-memory (connect ECONNREFUSED 127.0.0.1:5999)");
    // no pg wired → the ledger commands say what an in-memory session gets
    expect(out).toContain("no persistent ledger — in-memory sessions don't write one");
  });

  it("the live assistant answers through @google/genai, prompted by the session's mode", async () => {
    process.env.GEMINI_API_KEY = "k";
    const generate = vi.fn(async () => ({ text: "Hello! What can I do for you?" }));
    genai.GoogleGenAI.mockImplementation(function () {
      return { models: { generateContent: generate } };
    });
    const { out } = await runMain([], ["hi", "/exit"]); // no --mock + a key → the live boot
    expect(out).toContain("Hello! What can I do for you?");
    expect(genai.GoogleGenAI).toHaveBeenCalledWith({ apiKey: "k", httpOptions: { apiVersion: "v1beta" } });
    expect(generate).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "gemini-2.5-flash",
        contents: "hi",
        config: { systemInstruction: "You are a helpful assistant. Answer helpfully and concisely." },
      }),
    );
  });

  it("an empty Gemini reply prints the placeholder instead of a blank line", async () => {
    process.env.GEMINI_API_KEY = "k";
    genai.GoogleGenAI.mockImplementation(function () {
      return { models: { generateContent: async () => ({}) } };
    });
    const { out } = await runMain([], ["hi", "/exit"]);
    expect(out).toContain("(empty reply)");
  });

  it("a failing assistant generation is one line — the REPL goes on", async () => {
    process.env.GEMINI_API_KEY = "k";
    genai.GoogleGenAI.mockImplementation(function () {
      return {
        models: {
          generateContent: async () => {
            throw new Error("quota exceeded");
          },
        },
      };
    });
    const { out } = await runMain([], ["hi", "/stats", "/exit"]);
    expect(out).toContain("  [assistant generation failed: quota exceeded]");
    expect(out).toContain("  session: 1 messages"); // the turn still counted, the loop still ran
  });

  it("a real boot judges a file turn by default — no flag, no downgrade", async () => {
    process.env.GEMINI_API_KEY = "k";
    const { dir, png } = fileFixtures();
    try {
      const { out } = await runMain([], [`/file ${png} hi`, "/exit"]);
      expect(out).toContain("judge p    0.95"); // the stubbed judge decided the photo
      expect(google.createGeminiDecisionsV2).toHaveBeenCalledWith({ apiKey: "k" }); // the default line
      expect(out).not.toContain("pair p"); // real mode carries no twin — the deciding line alone
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("--judge google-v1 downgrades: a file turn falls through, exactly what /help warns about", async () => {
    process.env.GEMINI_API_KEY = "k";
    const { dir, png } = fileFixtures();
    try {
      const { out } = await runMain(["--judge", "google-v1"], [`/file ${png} hi`, "/exit"]);
      expect(google.createGeminiDecisions).toHaveBeenCalledWith({ apiKey: "k" }); // the downgrade built
      expect(google.createGeminiDecisionsV2).not.toHaveBeenCalled(); // v2 composes nowhere in this boot
      expect(out).toContain("┌─ verdict"); // the turn still produced a verdict box …
      expect(out).toContain("leg        orchestrator"); // … from no leg at all
      expect(out).not.toContain("judge p"); // the judge was never asked
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("--judge with any other value refuses the boot", async () => {
    process.argv = ["node", "/app/dist/playground.js", "--judge", "google-v2"];
    await expect(main()).rejects.toThrow(ExitRequest);
    expect(errored.join("\n")).toContain('  --judge needs "google-v1" (the only supported value');
    expect(errored.join("\n")).toContain('got "google-v2"');
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  it("--judge with no value at all refuses the boot the same way", async () => {
    process.argv = ["node", "/app/dist/playground.js", "--judge"];
    await expect(main()).rejects.toThrow(ExitRequest);
    expect(errored.join("\n")).toContain('--judge needs "google-v1" (the only supported value');
    expect(errored.join("\n")).toContain("got no value");
    expect(process.exit).toHaveBeenCalledWith(1);
  });
});

// ─── the one pg open ──────────────────────────────────────────────────────────

describe("openPgStores over the mocked bundle", () => {
  const logger: LoggerPort = { error: () => {} };

  it("a bundle that provisions is handed back as the session's stores", async () => {
    const bundle = pgBundle();
    pg.createPgStores.mockResolvedValue(bundle);
    await expect(openPgStores(URL_, logger)).resolves.toBe(bundle);
    expect(pg.createPgStores).toHaveBeenCalledWith({ connectionString: URL_ }, { defaultMode: "shadow" });
  });

  it("a factory that throws is one loud line and undefined — never a crash", async () => {
    const calls: [string, Record<string, unknown>?][] = [];
    pg.createPgStores.mockRejectedValue(new AggregateError([], "")); // the dual-stack blank message
    const loud: LoggerPort = { error: (message, meta) => void calls.push([message, meta]) };
    await expect(openPgStores(URL_, loud, "enforce")).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toContain("pg provisioning failed — falling back to in-memory (pg unreachable)");
    expect(calls[0][1]?.error).toBe("pg unreachable"); // what the banner's fallback line will carry
  });
});

// ─── the bin bootstrap ────────────────────────────────────────────────────────

describe("bootIfDirect", () => {
  it("a direct run whose main() fails is loud on stderr and exits nonzero", async () => {
    let exitCode: number | undefined;
    vi.mocked(process.exit).mockImplementation(((code?: number) => {
      exitCode = code;
      return undefined as never; // no throw here: the .catch chain must be allowed to settle
    }) as typeof process.exit);
    readlineMock.createInterface.mockImplementation(() => {
      throw new Error("readline is down");
    });
    process.argv = ["node", "/app/dist/playground.js", "--mock"];
    bootIfDirect("/app/dist/playground.js", "/app/dist/playground.js");
    await new Promise((resolve) => setImmediate(resolve));
    expect(errored.join("\n")).toContain("readline is down");
    expect(exitCode).toBe(1);
  });

  it("an imported module never boots — the run function is not called", async () => {
    const run = vi.fn(async () => {});
    bootIfDirect("/opt/vitest/vitest.mjs", "/app/dist/playground.js", run);
    bootIfDirect(undefined, "/app/dist/playground.js", run);
    bootIfDirect("/app/dist/playground.js", undefined, run);
    expect(run).not.toHaveBeenCalled();
    expect(readlineMock.createInterface).not.toHaveBeenCalled();
  });
});

describe("main — an @mention can reach a file OUTSIDE the working directory", () => {
  it("@../ walks the parent and attaches the file, spelled as it was typed", async () => {
    const outside = mkdtempSync(join(tmpdir(), "asguard-outside-"));
    const name = `escape-${Math.random().toString(36).slice(2, 8)}.png`;
    writeFileSync(join(outside, name), Buffer.from(PNG_1X1, "base64"));
    try {
      delete (process.stdin as { isTTY?: boolean }).isTTY;
      // a relative path that climbs out of process.cwd(), exactly as a user would type it
      const typed = relative(process.cwd(), join(outside, name));
      stdinPipe.text = `describe @${typed}\n/exit\n`;
      const { out } = await runMain(["--mock"], []);
      expect(out).toContain(`attached ${typed} — image/image/png`);
      expect(out).not.toContain("no match for");
      expect(out).toContain("┌─ verdict");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
