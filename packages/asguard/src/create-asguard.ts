import type {
  DecisionPort,
  EmbeddingPort,
  LoggerPort,
  ModeStore,
  StoresBundle,
  TopicGuardConfig,
  Verdict,
  VerdictSink,
} from "@triptip-org/asguard-core";
import {
  createMemoryStores,
  createTopicGuard,
  DEFAULT_CONFIG,
  DecisionsLeg,
  DriftTracker,
  EmbedTextLeg,
} from "@triptip-org/asguard-core";
import { createGeminiEmbedding } from "@triptip-org/asguard-embeddings-google";
import { createGeminiDecisions } from "@triptip-org/asguard-decisions-google";
// type-only: the runtime load is a lazy `await import` inside createAsguard, so a deployment
// that never passes `pg` never loads the pg stack at all.
import type { PgDeps } from "@triptip-org/asguard-storage-pg";

/** cluster → family + exemplar utterances. This is your scope, as data. */
export interface AsguardAnchorGroup {
  family: "in" | "out";
  examples: string[];
}

export interface AsguardOptions {
  /** Gemini API key (embedding + decision judge). */
  apiKey: string;
  /** Your product mission, in plain words. Feeds the judge's first question. */
  scope: string;
  /** Your scope as labeled exemplars — at least one "in" and one "out" cluster. */
  anchors: Record<string, AsguardAnchorGroup>;
  /** "shadow" (default — log, never block) or "enforce". */
  mode?: "shadow" | "enforce";
  /** Threshold overrides — calibration-pending defaults come from DEFAULT_CONFIG. */
  thresholds?: { tauPass?: number; tauBlock?: number; margin?: number };
  /** Judge allow/block bands — defaults 0.8/0.3 (calibrated native judge). */
  judgeBands?: { allow?: number; block?: number };
  /** Logger for verdicts and fail-open notices. Defaults to console. */
  logger?: LoggerPort;
  /**
   * Storage to plug in, one field at a time — `anchorStore`, `modeStore`, `driftStore`,
   * `verdictSink` (e.g. `createPgStores()` from @triptip-org/asguard-storage-pg). Unset
   * fields keep core's in-memory reference stores: right for a shadow-mode start.
   * Mutually exclusive with `pg` — passing both is a construction `Error`.
   */
  stores?: Partial<StoresBundle>;
  /**
   * The shipped pg plugin's connection details — pass `{ connectionString }` (or an injected
   * `{ pool }`) and the umbrella builds, provisions and wires the bundle itself, fail-open
   * per storage-pg's boot contract; the arm-time art gains the `storage` row from the
   * bundle's `info`. Requires @triptip-org/asguard-storage-pg to be installed (it is loaded
   * only when this option is set). Mutually exclusive with `stores`. Absent → in-memory.
   */
  pg?: PgDeps;
  /** Provider call budgets in ms — defaults from core DEFAULT_CONFIG (300 embed / 1500 judge). */
  timeouts?: { embedMs?: number; decisionsMs?: number };
  /**
   * Where pg storage lives — pass `createPgStores(...).info` (its `PgStorageInfo`, whose
   * extra `kind` field is ignored) and the arm-time art gains a `storage` row naming the
   * host, port, database and schema. Display metadata only: the shape has no field a
   * credential could ride in, so the printout inherits storage-pg's never-print guarantee.
   * Absent (in-memory) → no row at all, and the boot output is exactly what it always was.
   */
  storage?: { host: string; port: number; database: string; schema: string };
  /** Print the effective configuration at arm time via the logger. Default true. */
  printConfigOnArm?: boolean;
}

/**
 * The effective arm-time configuration, as data — `formatConfigArt` renders it. The same
 * fields the arm-time printout has always shown, just laid out instead of dumped.
 */
export interface ConfigArt {
  mode: "shadow" | "enforce";
  scope: string;
  anchors: { cluster: string; family: "in" | "out"; examples: number }[];
  thresholds: { tauPass: number; tauBlock: number; margin: number; llmAllow: number; llmBlock: number };
  timeouts: { embedMs: number; decisionsMs: number };
  questions: readonly string[];
  /** Where pg storage lives — `PgStorageInfo` minus its `kind`. Absent → no `storage` row. */
  storage?: { host: string; port: number; database: string; schema: string };
  /** ANSI escape codes in the rendering — the caller gates this (stderr is a TTY, no NO_COLOR). */
  colored: boolean;
}

/** Inner width of the config box (chars between the two │ borders) — fits an 80-column terminal. */
const CONFIG_BOX_INNER = 72;
/** Box title, spelled into the top border. */
const CONFIG_TITLE = "asguard effective configuration";

/** Word-wrap to `width`; a single token longer than the line is hard-broken across lines. */
function wrapWords(text: string, width: number): string[] {
  if (width <= 0) return [text];
  const lines: string[] = [];
  let line = "";
  const place = (chunk: string): void => {
    if (line !== "" && line.length + 1 + chunk.length > width) {
      lines.push(line);
      line = "";
    }
    if (line !== "") line += " ";
    line += chunk;
  };
  for (const word of text.split(/\s+/)) {
    if (word === "") continue;
    if (word.length <= width) {
      place(word);
      continue;
    }
    if (line !== "") {
      lines.push(line);
      line = "";
    }
    for (let i = 0; i < word.length; i += width) place(word.slice(i, i + width));
  }
  if (line !== "") lines.push(line);
  return lines;
}

/**
 * The arm-time configuration as a bordered box. Pure: the layout is computed on plain text
 * and the escape codes are applied per segment afterwards, so stripping them yields exactly
 * the `colored: false` rendering — color never moves a character. Colors: cyan frame, bold
 * label column, dim list numbers.
 */
export function formatConfigArt(art: ConfigArt): string {
  // the label column is as wide as the labels THIS rendering uses — an absent field does not
  // spend columns, so an in-memory boot renders exactly what it always rendered
  const labels = ["mode", "scope", "anchors", "thresholds", "timeouts", "questions"];
  if (art.storage) labels.push("storage");
  const labelWidth = Math.max(...labels.map((l) => l.length));
  // indent of the value column in CONTENT units: label column + gap. The "│ " border padding
  // is already part of every emitted line, so it must not be counted again here.
  const valueIndent = labelWidth + 2;
  const paint = (code: string, text: string): string =>
    art.colored ? `\x1b[${code}m${text}\x1b[0m` : text;

  type Segment = { text: string; color?: string };
  type Row = {
    indent: number;
    label?: string;
    prefix?: string;
    text: string;
    hang: number;
    /** pre-aligned (the anchor table): never re-wrapped, so the columns stay columns */
    raw?: boolean;
  };
  const rows: Row[] = [];
  const field = (label: string, text: string): void => {
    rows.push({ indent: 0, label, text, hang: 0 });
  };
  const sub = (text: string, hang = 0): void => {
    rows.push({ indent: valueIndent, text, hang });
  };

  const two = (n: number): string => n.toFixed(2);
  const anchorWidth = Math.max(...art.anchors.map((a) => a.cluster.length), 0);
  const anchorRow = (a: ConfigArt["anchors"][number]): string =>
    `${a.cluster.padEnd(anchorWidth)}  ${a.family}  ${a.examples} example${a.examples === 1 ? "" : "s"}`;

  field("mode", art.mode);
  field("scope", art.scope);
  if (art.anchors.length === 0) field("anchors", "(none)");
  else {
    art.anchors.forEach((anchor, i) => {
      rows.push({
        indent: i === 0 ? 0 : valueIndent,
        label: i === 0 ? "anchors" : undefined,
        text: anchorRow(anchor),
        hang: 0,
        raw: true,
      });
    });
  }
  field(
    "thresholds",
    `τ pass ≥ ${two(art.thresholds.tauPass)} · τ block ≥ ${two(art.thresholds.tauBlock)}` +
      ` · margin ≥ ${two(art.thresholds.margin)}`,
  );
  sub(
    `judge allow ≥ ${two(art.thresholds.llmAllow)} · judge redirect ≤ ${two(art.thresholds.llmBlock)}`,
  );
  field("timeouts", `embed ${art.timeouts.embedMs}ms · decisions ${art.timeouts.decisionsMs}ms`);
  // where the data lives, only when the caller wired pg: the fields are `PgStorageInfo`'s,
  // which carries no credential by shape — the printout cannot leak what it never receives.
  // Pre-aligned like the anchor table (`pg` is a kind tag, set off from the value by two
  // spaces, which the word-wrapper would otherwise collapse) — and, like that table, still
  // wrapping rather than breaking the rectangle when a long host runs out of columns.
  if (art.storage) {
    rows.push({
      indent: 0,
      label: "storage",
      text: `pg  ${art.storage.host}:${art.storage.port}/${art.storage.database} · schema ${art.storage.schema}`,
      hang: 0,
      raw: true,
    });
  }
  if (art.questions.length === 0) field("questions", "(none)");
  else {
    art.questions.forEach((question, i) => {
      const prefix = `${i + 1}. `;
      rows.push({
        indent: i === 0 ? 0 : valueIndent,
        label: i === 0 ? "questions" : undefined,
        prefix,
        text: question,
        hang: prefix.length,
      });
    });
  }

  const body: Segment[][] = [];
  for (const row of rows) {
    // the first line spends columns on the label column AND its own prefix; continuations hang
    // from the value column, plus the prefix width so they align under the item's own text
    const prefixWidth = row.prefix?.length ?? 0;
    const labelSpend = row.label === undefined ? 0 : labelWidth + 2;
    const contIndent = row.indent + row.hang + labelSpend;
    const firstWidth = CONFIG_BOX_INNER - 2 - row.indent - labelSpend - prefixWidth;
    const avail = Math.min(firstWidth, CONFIG_BOX_INNER - 2 - contIndent);
    const wrapped =
      row.raw && row.text.length <= avail ? [row.text] : wrapWords(row.text, avail);
    if (wrapped.length === 0) wrapped.push("");

    const head: Segment[] = [];
    if (row.indent > 0) head.push({ text: " ".repeat(row.indent) });
    if (row.label !== undefined) head.push({ text: `${row.label.padEnd(labelWidth)}  `, color: "1" });
    if (row.prefix !== undefined) head.push({ text: row.prefix, color: "2" });
    head.push({ text: wrapped[0] });
    body.push(head);
    for (const chunk of wrapped.slice(1)) body.push([{ text: `${" ".repeat(contIndent)}${chunk}` }]);
  }

  const frame = (left: string, right: string, fill: string): string =>
    paint("36", `${left}${fill}${right}`);
  return [
    frame("┌─", "┐", ` ${CONFIG_TITLE} ${"─".repeat(CONFIG_BOX_INNER - 3 - CONFIG_TITLE.length)}`),
    ...body.map((segments) => {
      const plain = segments.map((s) => s.text).join("");
      const colored = segments
        .map((s) => (s.color === undefined ? s.text : paint(s.color, s.text)))
        .join("");
      return `│ ${colored}${" ".repeat(Math.max(0, CONFIG_BOX_INNER - 2 - plain.length))} │`;
    }),
    frame("└", "┘", "─".repeat(CONFIG_BOX_INNER)),
  ].join("\n");
}

export interface AsguardCheckInput {
  text: string;
  identityKey: string;
  sessionId?: string;
  agent?: string;
}

export interface AsguardGuard {
  /** The mode this guard was created with. */
  readonly mode: "shadow" | "enforce";
  check(input: AsguardCheckInput): Promise<Verdict>;
}

export interface AsguardWiring {
  guard: AsguardGuard;
  config: TopicGuardConfig;
  /** Live in-memory modes unless you injected your own: `set` flips a single agent at runtime. */
  modeStore: ModeStore;
  /** Log wrapper around the wired verdict sink — every verdict is logged AND sunk. */
  sink: VerdictSink;
  /** Embeds the configured anchors once. createAsguard awaits this for you. */
  seed(): Promise<void>;
  errors: string[];
}

/**
 * Wiring shared by the public factory and tests: builds the real cascade on
 * in-memory defaults, with the anchors embedded lazily via `seed()`.
 */
export function createAsguardFromPorts(deps: {
  embedding: EmbeddingPort;
  decisions: DecisionPort;
  logger: LoggerPort;
  opts: AsguardOptions;
  mode: "shadow" | "enforce";
  /** Per-field storage override — unset fields fall back to core's reference stores. */
  stores?: Partial<StoresBundle>;
}): AsguardWiring {
  const { embedding, decisions, logger, opts, mode } = deps;
  const errors: string[] = [];

  const config: TopicGuardConfig = {
    ...DEFAULT_CONFIG,
    defaultMode: mode,
    questions: [
      `${opts.scope} Given that scope, is this message within it?`,
      DEFAULT_CONFIG.questions[1],
      DEFAULT_CONFIG.questions[2],
    ],
  };
  if (opts.timeouts?.embedMs !== undefined) config.timeoutEmbedMs = opts.timeouts.embedMs;
  if (opts.timeouts?.decisionsMs !== undefined) config.timeoutDecisionsMs = opts.timeouts.decisionsMs;
  if (opts.thresholds?.tauPass !== undefined) config.tauPass = opts.thresholds.tauPass;
  if (opts.thresholds?.tauBlock !== undefined) config.tauBlock = opts.thresholds.tauBlock;
  if (opts.thresholds?.margin !== undefined) config.margin = opts.thresholds.margin;
  if (opts.judgeBands?.allow !== undefined) config.llmAllow = opts.judgeBands.allow;
  if (opts.judgeBands?.block !== undefined) config.llmBlock = opts.judgeBands.block;

  // arm-time configuration printout: everything a maintainer needs to verify
  // the guard is what they think it is, laid out instead of dumped. Anchor
  // EXAMPLES are omitted (counts only) — they are operator-authored content,
  // fine to show, but the summary stays compact. The machine-readable path is
  // `wiring.config` (and the playground's `/export`), not this print.
  if (opts.printConfigOnArm !== false) {
    // color rides the same stderr the logger writes to: only a real terminal
    // gets escapes, and NO_COLOR (the de-facto no-color standard) turns them
    // off even there.
    const colored = process.stderr.isTTY === true && !process.env.NO_COLOR;
    logger.error(
      formatConfigArt({
        mode,
        scope: opts.scope,
        anchors: Object.entries(opts.anchors).map(([cluster, group]) => ({
          cluster,
          family: group.family,
          examples: group.examples.length,
        })),
        thresholds: {
          tauPass: config.tauPass,
          tauBlock: config.tauBlock,
          margin: config.margin,
          llmAllow: config.llmAllow,
          llmBlock: config.llmBlock,
        },
        timeouts: { embedMs: config.timeoutEmbedMs, decisionsMs: config.timeoutDecisionsMs },
        questions: config.questions,
        storage: opts.storage,
        colored,
      }),
    );
  }
  if (opts.timeouts?.embedMs !== undefined) config.timeoutEmbedMs = opts.timeouts.embedMs;
  if (opts.timeouts?.decisionsMs !== undefined) config.timeoutDecisionsMs = opts.timeouts.decisionsMs;
  if (opts.thresholds?.tauPass !== undefined) config.tauPass = opts.thresholds.tauPass;
  if (opts.thresholds?.tauBlock !== undefined) config.tauBlock = opts.thresholds.tauBlock;
  if (opts.thresholds?.margin !== undefined) config.margin = opts.thresholds.margin;
  if (opts.judgeBands?.allow !== undefined) config.llmAllow = opts.judgeBands.allow;
  if (opts.judgeBands?.block !== undefined) config.llmBlock = opts.judgeBands.block;

  // storage plugs in exactly like an LLM-vendor adapter does: whatever you pass wins its
  // field, and the rest is core's in-memory reference (the mode store seeded with the
  // creation mode, so `set` stays live for a runtime per-agent flip).
  const bundle: StoresBundle = {
    ...createMemoryStores({ defaultMode: mode }),
    ...deps.stores,
  };

  // the log line is decoration on whatever sink is wired — both channels see every verdict.
  const sink: VerdictSink = {
    write: async (verdict) => {
      logger.error(
        `verdict ${verdict.agent} ${verdict.action} leg=${verdict.leg} flagged=${String(verdict.flagged)}`,
      );
      await bundle.verdictSink.write(verdict);
    },
  };

  const drift = new DriftTracker({ store: bundle.driftStore, config });
  const guard = createTopicGuard({
    legs: [
      new EmbedTextLeg({ embedding, anchors: bundle.anchorStore, config, logger, familyOf }),
      new DecisionsLeg({ decisions, config, logger }),
    ],
    drift,
    sink,
    modes: bundle.modeStore,
    config,
    logger,
  });

  function familyOf(cluster: string): "in" | "out" {
    return opts.anchors[cluster]?.family === "in" ? "in" : "out";
  }

  let seeded: Promise<void> | undefined;
  const seed = (): Promise<void> => {
    seeded ??= (async () => {
      for (const [cluster, group] of Object.entries(opts.anchors)) {
        const embedded: { utterance: string; vector: Float32Array; modelVersion: string }[] = [];
        for (const utterance of group.examples) {
          embedded.push({ utterance, ...(await embedding.embed(utterance, { modality: "text" })) });
        }
        for (const { utterance, vector, modelVersion } of embedded) {
          await bundle.anchorStore.upsert({
            id: `${cluster}:${utterance}`,
            cluster,
            utterance,
            vector,
            corpusVersion: "asguard-v1",
            modelVersion,
            modality: "text",
          });
        }
      }
    })().catch((err: unknown) => {
      seeded = undefined; // allow a retry on the next seed/check
      const message = err instanceof Error ? err.message : String(err);
      errors.push(message);
      logger.error("asguard seeding failed — embed leg will abstain until it succeeds", {
        error: message,
      });
      throw err;
    });
    return seeded;
  };

  const asguardGuard: AsguardGuard = {
    mode,
    check: async (input: AsguardCheckInput): Promise<Verdict> => {
      await seed();
      return guard.check({
        modality: "text",
        content: input.text,
        meta: { identityKey: input.identityKey, sessionId: input.sessionId ?? input.identityKey },
        agent: input.agent ?? "asguard",
      });
    },
  };

  return { guard: asguardGuard, config, modeStore: bundle.modeStore, sink, seed, errors };
}

/**
 * The front door. One async call: anchors are embedded once, the cascade is
 * fully armed (in shadow mode by default) when the promise resolves.
 */
export async function createAsguard(opts: AsguardOptions): Promise<AsguardGuard> {
  if (opts.pg && opts.stores) {
    throw new Error(
      "asguard: pass either pg or stores — both configure the same storage " +
        "(pg builds the bundle from your connection details; stores takes a ready bundle)",
    );
  }
  let stores = opts.stores;
  let armOpts: AsguardOptions = opts;
  if (opts.pg) {
    // lazy: a deployment that never passes `pg` never loads the pg stack. The bundle's
    // construction is fail-open (storage-pg's boot contract), and its `info` is what the
    // arm-time art renders in the storage row.
    const { createPgStores } = await import("@triptip-org/asguard-storage-pg");
    const bundle = await createPgStores(opts.pg, { logger: opts.logger ?? console });
    stores = bundle;
    armOpts = { ...opts, storage: bundle.info };
  }
  const wiring = createAsguardFromPorts({
    embedding: createGeminiEmbedding({ apiKey: opts.apiKey }),
    decisions: createGeminiDecisions({ apiKey: opts.apiKey }),
    logger: opts.logger ?? console,
    opts: armOpts,
    mode: opts.mode ?? "shadow",
    stores,
  });
  await wiring.seed();
  return wiring.guard;
}
