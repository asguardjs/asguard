import type {
  AsguardAnchorPack,
  Attachment,
  ComposedAnchor,
  ComposeResult,
  DecisionPort,
  EmbeddingPort,
  LocalAnchorGroup,
  LoggerPort,
  Modality,
  ModeStore,
  StoresBundle,
  ThresholdOverrides,
  TopicGuardConfig,
  Verdict,
  VerdictSink,
} from "@asguardjs/asguard-core";
import {
  composeAnchors,
  createMemoryStores,
  createTopicGuard,
  DEFAULT_CONFIG,
  DecisionsLeg,
  DriftTracker,
  EmbedTextLeg,
  JudgePairLeg,
} from "@asguardjs/asguard-core";
import { createGeminiEmbedding } from "@asguardjs/asguard-embeddings-google";
import {
  createGeminiDecisions,
  createGeminiDecisionsV2,
  SUGGESTED_THRESHOLDS_V2,
} from "@asguardjs/asguard-decisions-google";
// type-only: the runtime load is the lazy `await import` below — no `pg`, no pg stack loaded.
import type { PgDeps } from "@asguardjs/asguard-storage-pg";

/** cluster → family + exemplar utterances. */
export interface AsguardAnchorGroup {
  family: "in" | "out";
  examples: string[];
}

/** corpus_version stamped on consumer-local rows. */
const LOCAL_CORPUS_VERSION = "asguard-v1";

/** The shipped starter pack id — used to detect a generic-only install. */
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
  /** Starter anchor packs, composed with `anchors` at seed time. Pack rows are namespaced
   *  (`pack:cluster`), carry provenance, and are swept on a version bump — a bump re-embeds
   *  only its diff. Your own `anchors` are never swept; seeding is incremental per row. */
  packs?: AsguardAnchorPack[];
  /** "shadow" (default — log, never block) or "enforce". */
  mode?: "shadow" | "enforce";
  /** `false` (default — core's): file turns are telemetry-only until multimodal calibration
   *  exists, so a non-text turn's non-allow verdict converts exactly as shadow does and never
   *  feeds the drift streak. `true` opts file turns into real enforcement. A no-op in shadow
   *  mode, where the conversion is unconditional regardless of this flag. The drift gate is the
   *  exception either way: a lockout is identity policy earned from text, so it binds every
   *  modality — converted file-turn redirects never feed the streak, but an existing lockout
   *  still blocks a file turn. */
  multimodalEnforce?: boolean;
  /** Threshold overrides; defaults come from DEFAULT_CONFIG. */
  thresholds?: { tauPass?: number; tauBlock?: number; margin?: number };
  /** Per-agent replacement for any of the five cascade thresholds (`llmAllow`/`llmBlock`
   *  included) — the orchestrator resolves the turn agent's entry before every cascade and the
   *  legs band on that. Unset keys, unknown agents, and a wholly absent map fall back to the
   *  globals above. Forwarded verbatim onto the effective config. */
  thresholdsByAgent?: Record<string, ThresholdOverrides>;
  /** Judge allow/block bands; defaults 0.8/0.3. */
  judgeBands?: { allow?: number; block?: number };
  /** Which judge line decides: `"google-v2"` (default — the gemini-decision-2 line, which
   *  judges chat AND every file modality, seeded with its provisional `SUGGESTED_THRESHOLDS_V2`
   *  bands) or `"google-v1"` to downgrade to the calibrated gemini-decision-1 adapter, whose
   *  cascade is text-only — file turns then find no decider and fall through, telemetry-only.
   *  An explicit `judgeBands` wins over either seed. v2's bands are provisional until the first
   *  paired-verdict re-fit, so enforcing under v2 before that fit is an operator choice; shadow
   *  mode stays telemetry-only regardless. */
  judge?: "google-v1" | "google-v2";
  /** The migration twin: run a SECOND judge beside the deciding cascade and store the raw pair
   *  (`v2_p`/`v2_band`) so a fit can calibrate v2 against v1's outcomes — pair first, re-fit,
   *  then drop the twin. One extra judge call per evaluated turn. REQUIRES the downgrade
   *  (`judge: "google-v1"`): pairing exists to pair v2 beside a deciding v1, so under the v2
   *  default the flag is a construction `Error` — the pair would duplicate the deciding judge. */
  judgeShadowPair?: boolean;
  /** Logger for verdicts and fail-open notices. Defaults to console. */
  logger?: LoggerPort;
  /** Storage to plug in, one field at a time (`anchorStore`, `modeStore`, `driftStore`,
   *  `verdictSink` — e.g. `createPgStores()`). Unset fields keep core's in-memory reference
   *  stores. Mutually exclusive with `pg` — passing both is a construction `Error`. */
  stores?: Partial<StoresBundle>;
  /** pg connection details (`{ connectionString }` or `{ pool }`): the umbrella builds,
   *  provisions and wires the bundle itself, fail-open per storage-pg's boot contract, and
   *  the arm-time art gains the `storage` row. Requires @asguardjs/asguard-storage-pg.
   *  Mutually exclusive with `stores`; absent → in-memory. */
  pg?: PgDeps;
  /** `pg` only — `false` withholds the verdicts ledger: no table, a quiet no-op sink, and
   *  one boot line saying calibration data will not accumulate. Forwarded verbatim to the
   *  lazy `createPgStores`; without `pg` it means nothing. */
  telemetry?: boolean;
  /** `pg` only — the Postgres schema the five tables live under (storage-pg's default
   *  `"asguard"`; must be a plain identifier). Forwarded verbatim; without `pg`, meaningless. */
  schema?: string;
  /** Provider call budgets in ms — defaults from core DEFAULT_CONFIG (300 embed / 1500 judge,
   *  10000 for the judge on a turn carrying attachments: a multimodal round-trip is seconds). */
  timeouts?: { embedMs?: number; decisionsMs?: number; fileDecisionsMs?: number };
  /** Where pg storage lives — pass `createPgStores(...).info` (extra `kind` field ignored)
   *  and the arm-time art gains a `storage` row. Display metadata only: no field a credential
   *  could ride in, so the printout inherits storage-pg's never-print guarantee. Absent → no
   *  row at all. */
  storage?: { host: string; port: number; database: string; schema: string };
  /** Print the effective configuration at arm time via the logger. Default true. */
  printConfigOnArm?: boolean;
}

/** The effective arm-time configuration, as data — `formatConfigArt` renders it. */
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

/** The arm-time configuration as a bordered box. Layout is computed on plain text and escape
 *  codes applied per segment afterwards, so stripping them yields exactly the `colored: false`
 *  rendering. Colors: cyan frame, bold labels, dim list numbers. */
export function formatConfigArt(art: ConfigArt): string {
  // label column sized to THIS rendering's labels — an absent field (storage) spends no columns
  const labels = ["mode", "scope", "anchors", "thresholds", "timeouts", "questions"];
  if (art.storage) labels.push("storage");
  const labelWidth = Math.max(...labels.map((l) => l.length));
  // value-column indent in content units; the "│ " border padding is already on every line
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
  // Only when the caller wired pg. `PgStorageInfo` carries no credential by shape, so the
  // printout cannot leak what it never receives. Pre-aligned like the anchor table (the
  // two-space gap before the value would otherwise be collapsed by the word-wrapper).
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
    // the first line spends columns on label + prefix; continuations hang under the item's text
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
  /** Default "text". Non-text turns carry attachments and route to legs that declare them. */
  modality?: Modality;
  attachments?: Attachment[];
}

/** The composition a wiring seeds from. `composeAnchors` validates as it composes, and a bad
 *  composition must throw from `seed()`, never from construction: the playground rebuilds its
 *  wirings unseeded, so the error is parked here for `seed()` to raise. */
type Composition = { ok: true; result: ComposeResult } | { ok: false; error: Error };

/** The judge line an option bag resolves to — `google-v2` is the product's default, so an
 *  absent `judge` IS v2; only an explicit `judge: "google-v1"` downgrades. Every branch that
 *  used to read `opts.judge === "google-v2"` reads this, which is what makes the default path
 *  seed the v2 bands, judge files and arm the v2 port. */
function judgeLine(judge: AsguardOptions["judge"]): "google-v1" | "google-v2" {
  return judge ?? "google-v2";
}

/** `opts.anchors` (cluster → family + exemplars) as the composer's local-anchor shape. */
function localGroups(anchors: Record<string, AsguardAnchorGroup>): LocalAnchorGroup[] {
  return Object.entries(anchors).map(([cluster, group]) => ({
    cluster,
    family: group.family,
    utterances: group.examples,
  }));
}

/** Composes packs + local anchors once per wiring; pure, so the art, `familyOf` and every
 *  seed pass share one corpus. */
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

/** The art's anchor rows: one per cluster of the composed corpus, in composition order. */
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
  /** Cache invalidation for the thresholds API: drops the agent's cached judge bands (every
   *  agent's entry when the argument is absent) so a same-process `thresholdStore.set` lands on
   *  the very next `guard.check`, not on the cache window's expiry. Delegates to the core
   *  guard's hook; a wiring armed without a threshold store has no entries to drop, so it is a
   *  no-op either way. */
  refreshThresholds(agent?: string): void;
  /** Log wrapper around the wired verdict sink — every verdict is logged AND sunk. */
  sink: VerdictSink;
  /** The embedding port the fast path scores with — the ONLY sanctioned write-path embed
   *  call outside the cascade (the promote flow re-embeds through it, so promoted vectors
   *  carry the corpus's encoder). */
  embedding: EmbeddingPort;
  /** cluster → family, the same map the embed leg scores with (pack clusters folded, unknown
   *  → `out`, the leg's own default). The promote-preview suggestion asks it before asking
   *  the operator. */
  familyOf(cluster: string): "in" | "out";
  /** The composed corpus version `seed()` stamps rows with. A row written outside the seed
   *  (a promoted anchor) MUST carry it, or a consumer-pinned `anchorFilter.corpusVersion`
   *  hides it from the cascade. On a failed composition this is the pre-pack stamp. */
  corpusVersion: string;
  /** Composes packs + `anchors` and writes the corpus — incrementally, so an unchanged boot
   *  embeds nothing and a pack bump re-embeds only its diff before sweeping retired rows.
   *  createAsguard awaits this. */
  seed(): Promise<void>;
  errors: string[];
}

/** Wiring shared by the factory and tests: builds the real cascade on in-memory defaults with
 *  anchors embedded lazily via `seed()`. Returns the wiring PLUS the effective bundle it armed
 *  the guard with, so the front door can hand on the storage handle. */
export function createAsguardFromPorts(deps: {
  embedding: EmbeddingPort;
  decisions: DecisionPort;
  /** The judgeShadowPair twin — a second judge asked beside the cascade, abstaining always.
   *  Required when the migration posture is armed (`judge: "google-v1"` +
   *  `opts.judgeShadowPair`); under the v2 default the flag itself is refused. */
  pairDecisions?: DecisionPort;
  logger: LoggerPort;
  opts: AsguardOptions;
  mode: "shadow" | "enforce";
  /** Per-field storage override — unset fields fall back to core's reference stores. */
  stores?: Partial<StoresBundle>;
}): AsguardWiring & { stores: StoresBundle } {
  const { embedding, decisions, logger, opts, mode } = deps;
  const errors: string[] = [];
  const composition = composeOnce(opts);

  // pairing is the v1 migration posture, so it refuses the v2 default loud at boot: the twin
  // would only duplicate the judge that is already deciding (and both front doors funnel
  // through here, so neither path can arm it)
  if (opts.judgeShadowPair === true && judgeLine(opts.judge) === "google-v2") {
    throw new Error(
      "asguard: judgeShadowPair pairs the google-v2 judge beside a deciding google-v1 — under " +
        "google-v2 (the default) the pair would duplicate the deciding judge. For the migration " +
        'posture pass judge: "google-v1" together with judgeShadowPair: true',
    );
  }
  if (opts.judgeShadowPair === true && deps.pairDecisions === undefined) {
    throw new Error(
      "asguard: judgeShadowPair needs a twin to pair with — pass deps.pairDecisions " +
        "(createAsguardWiring builds it when judgeShadowPair is set); without it the pair " +
        "leg would silently never run",
    );
  }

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
  if (opts.timeouts?.fileDecisionsMs !== undefined) {
    config.timeoutDecisionsFileMs = opts.timeouts.fileDecisionsMs;
  }
  if (opts.thresholds?.tauPass !== undefined) config.tauPass = opts.thresholds.tauPass;
  if (opts.thresholds?.tauBlock !== undefined) config.tauBlock = opts.thresholds.tauBlock;
  if (opts.thresholds?.margin !== undefined) config.margin = opts.thresholds.margin;
  // the v2 default (an absent `judge` included) seeds the v2 line's own calibration profile —
  // provisional until the first paired-verdict re-fit, so enforcement under it is an operator
  // choice. Seeded BEFORE the judgeBands lines, so an explicit `judgeBands` still wins; the
  // explicit `judge: "google-v1"` downgrade keeps DEFAULT_CONFIG's fitted v1 bands.
  if (judgeLine(opts.judge) === "google-v2") {
    config.llmAllow = SUGGESTED_THRESHOLDS_V2.llmAllow;
    config.llmBlock = SUGGESTED_THRESHOLDS_V2.llmBlock;
  }
  if (opts.judgeBands?.allow !== undefined) config.llmAllow = opts.judgeBands.allow;
  if (opts.judgeBands?.block !== undefined) config.llmBlock = opts.judgeBands.block;
  if (opts.thresholdsByAgent !== undefined) config.thresholdsByAgent = opts.thresholdsByAgent;
  if (opts.multimodalEnforce !== undefined) config.multimodalEnforce = opts.multimodalEnforce;

  // arm-time printout: everything a maintainer needs to verify the guard is what they think
  // it is. Anchor EXAMPLES are omitted (counts only); the machine-readable path is
  // `wiring.config`, not this print.
  if (opts.printConfigOnArm !== false) {
    // escapes only on a real TTY; NO_COLOR turns them off even there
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
  if (opts.timeouts?.fileDecisionsMs !== undefined) {
    config.timeoutDecisionsFileMs = opts.timeouts.fileDecisionsMs;
  }
  if (opts.thresholds?.tauPass !== undefined) config.tauPass = opts.thresholds.tauPass;
  if (opts.thresholds?.tauBlock !== undefined) config.tauBlock = opts.thresholds.tauBlock;
  if (opts.thresholds?.margin !== undefined) config.margin = opts.thresholds.margin;
  // the v2 default (an absent `judge` included) seeds the v2 line's own calibration profile —
  // provisional until the first paired-verdict re-fit, so enforcement under it is an operator
  // choice. Seeded BEFORE the judgeBands lines, so an explicit `judgeBands` still wins; the
  // explicit `judge: "google-v1"` downgrade keeps DEFAULT_CONFIG's fitted v1 bands.
  if (judgeLine(opts.judge) === "google-v2") {
    config.llmAllow = SUGGESTED_THRESHOLDS_V2.llmAllow;
    config.llmBlock = SUGGESTED_THRESHOLDS_V2.llmBlock;
  }
  if (opts.judgeBands?.allow !== undefined) config.llmAllow = opts.judgeBands.allow;
  if (opts.judgeBands?.block !== undefined) config.llmBlock = opts.judgeBands.block;
  if (opts.thresholdsByAgent !== undefined) config.thresholdsByAgent = opts.thresholdsByAgent;
  if (opts.multimodalEnforce !== undefined) config.multimodalEnforce = opts.multimodalEnforce;

  // per-field merge: whatever you pass wins; the rest is core's in-memory reference (mode
  // store seeded with the creation mode, so `set` stays live for a runtime per-agent flip)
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
  // spec §S2.2: the v2 cascade wires all five modalities (file turns route judge-only — the
  // embed leg stays text), and the twin widens too. The two legs DECOUPLE: the DECIDING leg
  // takes the five under the v2 default, while the explicit `judge: "google-v1"` downgrade
  // stays text-only (file turns fall through, telemetry-only — the downgrade's honest shape).
  // The twin pairs all five whenever a twin is wired at all: the gate is `deps.pairDecisions`
  // presence, not `judgeShadowPair` (the wiring supplies one only for the migration posture; a
  // direct caller passing `pairDecisions` gets the widened twin too). Either way the migration
  // window (v1 deciding text) accrues file-turn pair rows as label-less distribution rows
  // instead of waiting for the re-fit.
  const judgeModalities: readonly Modality[] = judgeLine(opts.judge) === "google-v2"
    ? ["text", "image", "pdf", "audio", "video"]
    : ["text"];
  const pairModalities: readonly Modality[] = ["text", "image", "pdf", "audio", "video"];
  const guard = createTopicGuard({
    legs: [
      // the twin goes FIRST: every evaluated turn pairs before any deciding leg runs, so a
      // decisive embed/decisions verdict still carries its pair
      ...(deps.pairDecisions
        ? [new JudgePairLeg({ decisions: deps.pairDecisions, config, logger, modalities: pairModalities })]
        : []),
      new EmbedTextLeg({ embedding, anchors: bundle.anchorStore, config, logger, familyOf }),
      new DecisionsLeg({ decisions, config, logger, modalities: judgeModalities }),
    ],
    drift,
    sink,
    modes: bundle.modeStore,
    // the thresholds API: the bundle's per-agent judge bands overlay the config resolution —
    // every memory bundle carries one, and a consumer `stores:` partial that nils the field
    // leaves it undefined, which is core's pre-API cascade (no read, no cache, no overlay)
    thresholds: bundle.thresholdStore,
    // the operator's fail-mode switch. Optional on the bundle, so a pre-existing stores object
    // still satisfies the shape and the cascade simply fails open, as it always did
    ...(bundle.failModeStore && { failModes: bundle.failModeStore }),
    config,
    logger,
  });

  // cluster → family straight from the composed corpus; nothing re-consults `opts.anchors`
  // (a pack cluster is not in it) — the composer is where family is decided
  const clusterFamilies = new Map<string, "in" | "out">();
  if (composition.ok) {
    for (const anchor of composition.result.anchors) clusterFamilies.set(anchor.cluster, anchor.family);
  }

  function familyOf(cluster: string): "in" | "out" {
    return clusterFamilies.get(cluster) ?? "out";
  }

  // What `seed()` stamps pack rows with (local rows keep the pre-pack stamp — what a
  // local-only composition composes to anyway). A failed composition parks its error for
  // `seed()` and writes nothing, but promoted anchors still need a stamp: the pre-pack one.
  const corpusVersion = composition.ok ? composition.result.corpusVersion : LOCAL_CORPUS_VERSION;

  let seeded: Promise<void> | undefined;
  const seed = (): Promise<void> => {
    seeded ??= (async () => {
      const { anchors, corpusVersion, warnings } = corpusOf(composition);
      for (const warning of warnings) {
        logger.error(`asguard composition warning — ${warning}`);
      }
      // umbrella policy, not core's: the composer never looks at pack ids, so the
      // generic-only nudge lives here
      if (opts.packs !== undefined && opts.packs.length > 0
        && opts.packs.every((pack) => pack.id === GENERIC_PACK_ID)) {
        logger.error(GENERIC_ONLY_WARNING);
      }

      // incremental from what the store already holds: a row embeds only when its id is
      // missing or its utterance changed — an unchanged boot costs zero embed calls
      const stored = new Map(
        (await bundle.anchorStore.load("text")).map((row) => [row.id, row]),
      );

      // packs first (composer order), local rows last; each pack's sweep follows its own pass,
      // so a bump's retired rows go even when nothing needed embedding — the pass's writes
      // carry the new version (what `keepVersion` spares), and local rows carry no provenance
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
          // local rows keep the pre-pack stamp
          const stamp = anchor.packId === undefined ? LOCAL_CORPUS_VERSION : corpusVersion;
          const existing = stored.get(anchor.id);
          if (existing !== undefined
            && existing.utterance === anchor.utterance
            && existing.corpusVersion === stamp
            && existing.packVersion === anchor.packVersion) continue; // verbatim → nothing to do
          // same utterance, stale stamp → re-stamp in place, reusing the vector: a write, never an embed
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
        modality: input.modality ?? "text",
        content: input.text,
        attachments: input.attachments,
        meta: { identityKey: input.identityKey, sessionId: input.sessionId ?? input.identityKey },
        agent: input.agent ?? "asguard",
      });
    },
  };

  return {
    guard: asguardGuard,
    config,
    modeStore: bundle.modeStore,
    // the core guard's own invalidation, handed on: a same-process set through the bundle's
    // threshold store calls THIS, never the guard it wraps
    refreshThresholds: (agent?: string): void => guard.refreshThresholds(agent),
    sink,
    seed,
    errors,
    embedding,
    familyOf,
    corpusVersion,
    stores: bundle,
  };
}

/** What the front door builds and hands back: the guard AND the wiring behind it (mode store,
 *  config, seed, errors, sink, embedding, familyOf), the bundle backing the guard, and — when
 *  `pg` built it — the config that did. A framework module (graceful shutdown, an admin
 *  controller) needs exactly these handles. */
export interface AsguardWiringResult {
  /** The armed cascade — the same object `createAsguard` returns. */
  guard: AsguardGuard;
  wiring: AsguardWiring;
  /** The bundle THIS guard armed with — always present (pg's, or `stores` merged over the
   *  in-memory defaults). `close()` is the caller's to call: the factory-owned pg pool ends
   *  when they do; in-memory has nothing to close and resolves immediately, so no caller
   *  branches on which boot path ran. */
  stores: StoresBundle & { close(): Promise<void> };
  /** The `pg` config that built the bundle, handed straight back so a read surface (ledger
   *  commands, an operator controller) reaches the ledger without reconstructing credentials.
   *  Present only when `pg` built it; may carry credentials — never print, log, or serialize. */
  pgDeps?: PgDeps;
}

/** The front door's body, returning every handle it builds alongside the guard. */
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
    // lazy: never passing `pg` never loads the pg stack. Construction is fail-open
    // (storage-pg's boot contract); `info` feeds the art's storage row.
    const { createPgStores } = await import("@asguardjs/asguard-storage-pg");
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
    // the deciding line is v2 unless the operator downgraded to the calibrated v1 adapter
    decisions:
      judgeLine(opts.judge) === "google-v1"
        ? createGeminiDecisions({ apiKey: opts.apiKey })
        : createGeminiDecisionsV2({ apiKey: opts.apiKey }),
    // the migration twin — built only for the v1 downgrade (the posture the flag exists for,
    // the only composition `judgeLine` lets past the guard), so no install silently gains a
    // per-turn judge call
    ...(judgeLine(opts.judge) === "google-v1" && opts.judgeShadowPair
      ? { pairDecisions: createGeminiDecisionsV2({ apiKey: opts.apiKey }) }
      : {}),
    logger: opts.logger ?? console,
    opts: armOpts,
    mode: opts.mode ?? "shadow",
    stores,
  });
  await wiring.seed();
  // a memory boot wraps the armed bundle in a no-op `close` — nothing to close, but the
  // method stays so a caller never branches on which boot path built the guard
  return built === undefined
    ? { guard: wiring.guard, wiring, stores: { ...armed, close: async () => {} } }
    : { guard: wiring.guard, wiring, stores: built, pgDeps };
}

/** The front door: one async call; anchors embedded once and the cascade fully armed
 *  (shadow by default) when the promise resolves. */
export async function createAsguard(opts: AsguardOptions): Promise<AsguardGuard> {
  const { guard } = await createAsguardWiring(opts);
  return guard;
}
