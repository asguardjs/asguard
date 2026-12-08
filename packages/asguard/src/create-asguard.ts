import type {
  AsguardAnchorPack,
  ComposedAnchor,
  ComposeResult,
  DecisionPort,
  EmbeddingPort,
  LocalAnchorGroup,
  LoggerPort,
  ModeStore,
  StoresBundle,
  TopicGuardConfig,
  Verdict,
  VerdictSink,
} from "@triptip-org/asguard-core";
import {
  composeAnchors,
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

/** The corpus_version consumer-local rows are stamped with — the pre-pack stamp, unchanged. */
const LOCAL_CORPUS_VERSION = "asguard-v1";

/** The one shipped starter pack; installing it alone is a posture, not a scope. */
const GENERIC_PACK_ID = "generic";

/** Surfaced when the installed packs carry nothing of the consumer's own domain. */
const GENERIC_ONLY_WARNING =
  "asguard pack warning — only the generic anchor pack is installed; add a domain pack "
  + "(or local anchors) so the embed leg knows your product, not just everyone's small talk";

export interface AsguardOptions {
  /** Gemini API key (embedding + decision judge). */
  apiKey: string;
  /** Your product mission, in plain words. Feeds the judge's first question. */
  scope: string;
  /** Your scope as labeled exemplars — at least one "in" and one "out" cluster. */
  anchors: Record<string, AsguardAnchorGroup>;
  /**
   * Starter anchor packs (data packages of labeled utterances), composed with `anchors` into
   * one corpus at seed time. A pack's rows are namespaced (`pack:cluster`), stamped with the
   * composed corpus version and the pack's provenance, and swept on a version bump — so
   * upgrading a pack re-embeds only its diff and drops its retired rows. Your own `anchors`
   * are never swept. Seeding is incremental per row: a boot whose corpus is already in the
   * store embeds nothing.
   */
  packs?: AsguardAnchorPack[];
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
  /**
   * `pg` only — `false` withholds the verdicts ledger entirely: storage-pg provisions no
   * table for it, ships a quiet no-op sink, and emits one boot line saying calibration data
   * will not accumulate. Absent or `true` provisions the ledger. Forwarded verbatim to the
   * lazy `createPgStores` call; without `pg` it means nothing (the in-memory sink is a quiet
   * no-op already).
   */
  telemetry?: boolean;
  /**
   * `pg` only — the Postgres schema asguard's four tables live under (storage-pg's own
   * default is `"asguard"`; it must be a plain identifier). Forwarded verbatim to the lazy
   * `createPgStores` call; without `pg` it means nothing (in-memory has no schema).
   */
  schema?: string;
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
  /** One row per cluster of the composed corpus — pack clusters namespaced, local ones as-is. */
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

/**
 * The composition a wiring seeds from. `composeAnchors` VALIDATES as it composes, and that
 * validation must throw from `seed()`, never from construction: the playground rebuilds its
 * wiring unseeded (and sometimes with no anchors at all), so a composition that cannot
 * compose is parked here as the error `seed()` will raise — through the wiring's loud
 * failure contract (log + `errors` + memo reset), not as a boot-time crash.
 */
type Composition = { ok: true; result: ComposeResult } | { ok: false; error: Error };

/** `opts.anchors` (cluster → family + exemplars) as the composer's local-anchor shape. */
function localGroups(anchors: Record<string, AsguardAnchorGroup>): LocalAnchorGroup[] {
  return Object.entries(anchors).map(([cluster, group]) => ({
    cluster,
    family: group.family,
    utterances: group.examples,
  }));
}

/**
 * Composes packs + local anchors once per wiring. Pure, so the result is shared by the
 * arm-time art, `familyOf` and every seed pass — one corpus, decided in one place.
 */
function composeOnce(opts: AsguardOptions): Composition {
  try {
    return { ok: true, result: composeAnchors(opts.packs ?? [], localGroups(opts.anchors)) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err : new Error(String(err)) };
  }
}

/** The composition's rows, or the parked validation error — the seed's only entry to it. */
function corpusOf(composition: Composition): ComposeResult {
  if (!composition.ok) throw composition.error;
  return composition.result;
}

/** The arm-time art's anchor rows when the composition failed to compose: the local ones. */
function artFromLocal(anchors: Record<string, AsguardAnchorGroup>): ConfigArt["anchors"] {
  return Object.entries(anchors).map(([cluster, group]) => ({
    cluster,
    family: group.family,
    examples: group.examples.length,
  }));
}

/**
 * The arm-time art's anchor rows: one row per cluster of the composed corpus, in composition
 * order (packs first, local anchors last) with each cluster's own row count — so a pack
 * install shows exactly what it contributes, next to what the operator authored.
 */
function artFromComposition(result: ComposeResult): ConfigArt["anchors"] {
  const clusters = new Map<string, { family: "in" | "out"; examples: number }>();
  for (const anchor of result.anchors) {
    const known = clusters.get(anchor.cluster);
    if (known === undefined) clusters.set(anchor.cluster, { family: anchor.family, examples: 1 });
    else known.examples += 1;
  }
  return [...clusters].map(([cluster, { family, examples }]) => ({ cluster, family, examples }));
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
  /**
   * The embedding port the cascade's fast path scores with — the ONLY sanctioned write-path
   * embed call outside the cascade. The promote flow re-embeds an utterance through it, so
   * the fresh vector carries the same encoder the corpus was built with.
   */
  embedding: EmbeddingPort;
  /**
   * cluster → family, the same map the embed leg scores with: packs (benign already folded
   * to `in` by the composer) and local groups answer as one, and an unknown cluster is
   * `out` — the leg's own default. The promote-preview suggestion asks it before it asks
   * the operator.
   */
  familyOf(cluster: string): "in" | "out";
  /**
   * The composed corpus version `seed()` stamps rows with. A row written outside the seed —
   * a promoted anchor — MUST carry this stamp, or a consumer-pinned
   * `anchorFilter.corpusVersion` load filter hides it from the cascade. When the composition
   * could not compose (the error `seed()` raises), nothing is ever stamped, and the field
   * carries the pre-pack stamp.
   */
  corpusVersion: string;
  /**
   * Composes packs + `anchors` into one corpus and writes it — incrementally, so a boot
   * whose rows are already in the store embeds nothing, and a pack bump re-embeds only that
   * pack's diff before sweeping its retired rows. createAsguard awaits this for you.
   */
  seed(): Promise<void>;
  errors: string[];
}

/**
 * Wiring shared by the public factory and tests: builds the real cascade on
 * in-memory defaults, with the anchors embedded lazily via `seed()`. The return is the
 * wiring PLUS the effective bundle it armed the guard with — memory defaults merged with
 * whatever the caller passed — so the front door can hand on the handle without a second
 * construction site deciding what "the storage behind this guard" is.
 */
export function createAsguardFromPorts(deps: {
  embedding: EmbeddingPort;
  decisions: DecisionPort;
  logger: LoggerPort;
  opts: AsguardOptions;
  mode: "shadow" | "enforce";
  /** Per-field storage override — unset fields fall back to core's reference stores. */
  stores?: Partial<StoresBundle>;
}): AsguardWiring & { stores: StoresBundle } {
  const { embedding, decisions, logger, opts, mode } = deps;
  const errors: string[] = [];
  const composition = composeOnce(opts);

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
        anchors: composition.ok ? artFromComposition(composition.result) : artFromLocal(opts.anchors),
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

  // cluster → family, straight from the composed corpus: packs (benign already folded to
  // `in` by the composer) and local groups land in one map, so nothing re-consults
  // `opts.anchors` — a pack cluster is not in that record, and the composer is the one place
  // family is decided.
  const clusterFamilies = new Map<string, "in" | "out">();
  if (composition.ok) {
    for (const anchor of composition.result.anchors) clusterFamilies.set(anchor.cluster, anchor.family);
  }

  function familyOf(cluster: string): "in" | "out" {
    return clusterFamilies.get(cluster) ?? "out";
  }

  // The composed corpus version — what `seed()` stamps pack rows with (local rows keep the
  // pre-pack stamp, which is exactly what a local-only composition composes to anyway). A
  // composition that failed to compose parks its error for `seed()` to raise and never
  // writes a row — but the wiring result still exposes this field, and the admin surface
  // stamps promoted anchors with it, so on a failed composition readers get the pre-pack
  // stamp itself: the version a local-only corpus carries, never a fabricated number.
  const corpusVersion = composition.ok ? composition.result.corpusVersion : LOCAL_CORPUS_VERSION;

  let seeded: Promise<void> | undefined;
  const seed = (): Promise<void> => {
    seeded ??= (async () => {
      const { anchors, corpusVersion, warnings } = corpusOf(composition);
      for (const warning of warnings) {
        logger.error(`asguard composition warning — ${warning}`);
      }
      // umbrella policy, not core's: the composer never looks at pack ids, so the "you
      // installed a starter pack but nothing of your own domain" nudge lives here
      if (opts.packs !== undefined && opts.packs.length > 0
        && opts.packs.every((pack) => pack.id === GENERIC_PACK_ID)) {
        logger.error(GENERIC_ONLY_WARNING);
      }

      // Incremental from what the store already holds: a row is embedded only when its id is
      // missing or its utterance changed, so an unchanged boot costs zero embed calls — and a
      // pack bump re-embeds just that pack's diff.
      const stored = new Map(
        (await bundle.anchorStore.load("text")).map((row) => [row.id, row]),
      );

      // Packs first (the composer's order), local anchors last; a pack's sweep follows its own
      // pass, so a bump's retired rows go even when nothing needed embedding — the rows this
      // pass (re)wrote carry the pack's version and are what `keepVersion` spares, and local
      // rows carry no provenance, so no sweep reaches them.
      const packRows = new Map<string, ComposedAnchor[]>();
      const localRows: ComposedAnchor[] = [];
      for (const anchor of anchors) {
        if (anchor.packId === undefined) localRows.push(anchor);
        else {
          const rows = packRows.get(anchor.packId);
          if (rows === undefined) packRows.set(anchor.packId, [anchor]);
          else rows.push(anchor);
        }
      }

      const write = async (rows: ComposedAnchor[]): Promise<void> => {
        for (const anchor of rows) {
          // pack rows stamp the composed corpus (what `anchorFilter.corpusVersion` pins);
          // consumer-local rows keep the pre-pack stamp the live local rows already carry
          const stamp = anchor.packId === undefined ? LOCAL_CORPUS_VERSION : corpusVersion;
          const existing = stored.get(anchor.id);
          if (existing !== undefined
            && existing.utterance === anchor.utterance
            && existing.corpusVersion === stamp
            && existing.packVersion === anchor.packVersion) continue; // verbatim → nothing to do
          // a carried row of a bumped pack (same utterance, stale stamp) re-stamps in place,
          // reusing its vector — the bump costs a write, never an embed
          const { vector, modelVersion } =
            existing !== undefined && existing.utterance === anchor.utterance
              ? { vector: existing.vector, modelVersion: existing.modelVersion }
              : await embedding.embed(anchor.utterance, { modality: "text" });
          await bundle.anchorStore.upsert({
            id: anchor.id,
            cluster: anchor.cluster,
            utterance: anchor.utterance,
            vector,
            corpusVersion: stamp,
            modelVersion,
            modality: "text",
            ...(anchor.packId === undefined
              ? {}
              : { packId: anchor.packId, packVersion: anchor.packVersion }),
          });
        }
      };

      for (const pack of opts.packs ?? []) {
        await write(packRows.get(pack.id) ?? []);
        await bundle.anchorStore.removeByPack(pack.id, { keepVersion: pack.version });
      }
      await write(localRows);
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

  return {
    guard: asguardGuard,
    config,
    modeStore: bundle.modeStore,
    sink,
    seed,
    errors,
    embedding,
    familyOf,
    corpusVersion,
    stores: bundle,
  };
}

/**
 * What the front door builds and hands back: the guard AND the wiring behind it (the mode
 * store a runtime per-agent flip needs, the effective config, the retryable `seed`, the
 * loud-failure ledger, the decorated sink, the embedding port, the family map), the bundle
 * that backs the guard, and — when `pg` built it — the config that did. A framework module
 * (a NestJS `onModuleDestroy`, an admin controller, a graceful-shutdown hook) needs exactly
 * those handles.
 */
export interface AsguardWiringResult {
  /** The armed cascade — the same object `createAsguard` returns. */
  guard: AsguardGuard;
  /** modeStore, config, seed, errors, sink, embedding, familyOf, corpusVersion. */
  wiring: AsguardWiring;
  /**
   * The bundle THIS guard armed with — always present: the pg bundle when `pg` built it,
   * the consumer-passed stores merged over the in-memory defaults when `stores` did, the
   * in-memory defaults alone otherwise. The old rule ("a consumer-passed `stores` partial
   * is not echoed") bends here deliberately: the admin surface needs the handle no matter
   * which boot path built the guard, and "which bundle backs THIS guard" is the honest
   * thing to hand back. `close()` is the caller's to call — the factory-owned pg pool ends
   * only when they do; in-memory has nothing to close and the method resolves immediately,
   * so a caller never branches on which boot path ran. Typed as the bundle plus `close` —
   * the one method the caller is on the hook for — rather than the bare bundle, so the type
   * says there is something to close.
   */
  stores: StoresBundle & { close(): Promise<void> };
  /**
   * The `pg` config that built the bundle, handed straight back — a read-side consumer (the
   * playground's ledger commands, an operator controller) reaches the ledger through it
   * without the caller reconstructing credentials. Present only when `pg` built the bundle:
   * in-memory boots leave it absent, and a caller-passed `stores` bundle is not echoed here
   * (the caller already holds the config they passed). The config may carry credentials —
   * never print, log, or serialize `pgDeps`.
   */
  pgDeps?: PgDeps;
}

/**
 * The front door's body, returning everything it builds. Same construction as ever — the
 * `pg`+`stores` mutual-exclusion error, the lazy pg stack, the awaited seed — it just no
 * longer throws the handles away.
 */
export async function createAsguardWiring(opts: AsguardOptions): Promise<AsguardWiringResult> {
  if (opts.pg && opts.stores) {
    throw new Error(
      "asguard: pass either pg or stores — both configure the same storage " +
        "(pg builds the bundle from your connection details; stores takes a ready bundle)",
    );
  }
  let stores = opts.stores;
  let armOpts: AsguardOptions = opts;
  let built: StoresBundle & { close(): Promise<void> } | undefined;
  let pgDeps: PgDeps | undefined;
  if (opts.pg) {
    // lazy: a deployment that never passes `pg` never loads the pg stack. The bundle's
    // construction is fail-open (storage-pg's boot contract), and its `info` is what the
    // arm-time art renders in the storage row.
    const { createPgStores } = await import("@triptip-org/asguard-storage-pg");
    const bundle = await createPgStores(opts.pg, {
      logger: opts.logger ?? console,
      telemetry: opts.telemetry,
      schema: opts.schema,
    });
    stores = bundle;
    built = bundle;
    pgDeps = opts.pg; // the read surface's inlet — the caller's own config, handed back
    armOpts = { ...opts, storage: bundle.info };
  }
  const { stores: armed, ...wiring } = createAsguardFromPorts({
    embedding: createGeminiEmbedding({ apiKey: opts.apiKey }),
    decisions: createGeminiDecisions({ apiKey: opts.apiKey }),
    logger: opts.logger ?? console,
    opts: armOpts,
    mode: opts.mode ?? "shadow",
    stores,
  });
  await wiring.seed();
  // The pg bundle keeps the factory's own `close`; a memory boot hands back the bundle the
  // guard armed with wrapped in a no-op — nothing to close, but the method stays so a
  // caller never branches on which boot path built the guard.
  return built === undefined
    ? { guard: wiring.guard, wiring, stores: { ...armed, close: async () => {} } }
    : { guard: wiring.guard, wiring, stores: built, pgDeps };
}

/**
 * The front door. One async call: anchors are embedded once, the cascade is
 * fully armed (in shadow mode by default) when the promise resolves.
 */
export async function createAsguard(opts: AsguardOptions): Promise<AsguardGuard> {
  const { guard } = await createAsguardWiring(opts);
  return guard;
}
