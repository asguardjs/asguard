import type {
  AnchorRow,
  AnchorStore,
  DecisionPort,
  DriftStore,
  EmbeddingPort,
  LoggerPort,
  ModeStore,
  TopicGuardConfig,
  Verdict,
  VerdictSink,
} from "@triptip-org/asguard-core";
import {
  createTopicGuard,
  DEFAULT_CONFIG,
  DecisionsLeg,
  DriftTracker,
  EmbedTextLeg,
} from "@triptip-org/asguard-core";
import { createGeminiEmbedding } from "@triptip-org/asguard-embeddings-google";
import { createGeminiDecisions } from "@triptip-org/asguard-decisions-google";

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
  /** Provider call budgets in ms — defaults from core DEFAULT_CONFIG (300 embed / 1500 judge). */
  timeouts?: { embedMs?: number; decisionsMs?: number };
  /** Print the effective configuration at arm time via the logger. Default true. */
  printConfigOnArm?: boolean;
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
  modeStore: ModeStore;
  sink: VerdictSink;
  /** Embeds the configured anchors once. createAsguard awaits this for you. */
  seed(): Promise<void>;
  errors: string[];
}

/** In-memory stores: right for shadow-mode start; swap via core ports later. */
function memoryDriftStore(): DriftStore {
  const streaks = new Map<string, number>();
  const blocks = new Map<string, Date>();
  return {
    isBlocked: async (k) => (blocks.get(k)?.getTime() ?? 0) > Date.now(),
    getStreak: async (k) => streaks.get(k) ?? 0,
    setStreak: async (k, s) => {
      streaks.set(k, s);
    },
    block: async (k, until) => {
      blocks.set(k, until);
    },
  };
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
  // the guard is what they think it is. Anchor EXAMPLES are omitted (counts
  // only) — they are operator-authored content, fine to show, but the summary
  // stays compact.
  if (opts.printConfigOnArm !== false) {
    logger.error(
      "asguard effective configuration:\n" +
        JSON.stringify(
          {
            mode,
            scope: opts.scope,
            anchors: Object.entries(opts.anchors).map(([cluster, g]) => ({
              cluster,
              family: g.family,
              examples: g.examples.length,
            })),
            timeouts: { embedMs: config.timeoutEmbedMs, decisionsMs: config.timeoutDecisionsMs },
            thresholds: {
              tauPass: config.tauPass,
              tauBlock: config.tauBlock,
              margin: config.margin,
              llmAllow: config.llmAllow,
              llmBlock: config.llmBlock,
            },
            questions: config.questions,
          },
          null,
          2,
        ),
    );
  }
  if (opts.timeouts?.embedMs !== undefined) config.timeoutEmbedMs = opts.timeouts.embedMs;
  if (opts.timeouts?.decisionsMs !== undefined) config.timeoutDecisionsMs = opts.timeouts.decisionsMs;
  if (opts.thresholds?.tauPass !== undefined) config.tauPass = opts.thresholds.tauPass;
  if (opts.thresholds?.tauBlock !== undefined) config.tauBlock = opts.thresholds.tauBlock;
  if (opts.thresholds?.margin !== undefined) config.margin = opts.thresholds.margin;
  if (opts.judgeBands?.allow !== undefined) config.llmAllow = opts.judgeBands.allow;
  if (opts.judgeBands?.block !== undefined) config.llmBlock = opts.judgeBands.block;

  const rows: AnchorRow[] = [];
  const anchorStore: AnchorStore = {
    load: async (modality) => rows.filter((r) => r.modality === modality),
    upsert: async (row) => {
      rows.push(row as AnchorRow);
      return row as AnchorRow;
    },
    remove: async () => {},
  };

  const modeStore: ModeStore = {
    resolve: async () => mode,
    set: async () => {
      // the simple surface fixes the mode at creation; use core's ports
      // directly when you need a runtime flip
    },
  };

  const sink: VerdictSink = {
    write: async (verdict) => {
      logger.error(
        `verdict ${verdict.agent} ${verdict.action} leg=${verdict.leg} flagged=${String(verdict.flagged)}`,
      );
    },
  };

  const drift = new DriftTracker({ store: memoryDriftStore(), config });
  const guard = createTopicGuard({
    legs: [
      new EmbedTextLeg({ embedding, anchors: anchorStore, config, logger, familyOf }),
      new DecisionsLeg({ decisions, config, logger }),
    ],
    drift,
    sink,
    modes: modeStore,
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
          await anchorStore.upsert({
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

  return { guard: asguardGuard, config, modeStore, sink, seed, errors };
}

/**
 * The front door. One async call: anchors are embedded once, the cascade is
 * fully armed (in shadow mode by default) when the promise resolves.
 */
export async function createAsguard(opts: AsguardOptions): Promise<AsguardGuard> {
  const wiring = createAsguardFromPorts({
    embedding: createGeminiEmbedding({ apiKey: opts.apiKey }),
    decisions: createGeminiDecisions({ apiKey: opts.apiKey }),
    logger: opts.logger ?? console,
    opts,
    mode: opts.mode ?? "shadow",
  });
  await wiring.seed();
  return wiring.guard;
}
