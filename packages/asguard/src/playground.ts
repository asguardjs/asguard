#!/usr/bin/env node
/**
 * asguard playground — an interactive workbench for experimenting with the guard.
 *
 *   npx asguard-playground              # live Gemini judge (needs GEMINI_API_KEY)
 *   npx asguard-playground --mock       # toy classifier, no key, no network
 *   npx asguard-playground --anchors ./my-scope.json
 *   npx asguard-playground --pg postgres://…   # state persists in Postgres
 *
 * Tune your scope interactively (/scope, /anchors load, /mode), inspect every
 * verdict (/why, /drift, /stats), then /export the tuned configuration as JSON
 * and /import it anywhere — the same shape `createAsguard` takes. `--pg` (or
 * ASGUARD_PG_URL) puts anchors, verdicts, drift and mode flips in Postgres; a
 * database that is down never blocks the REPL — it falls back to memory and
 * the banner says so.
 */
import { stdin as input, stdout as output } from "node:process";
import { readFileSync, writeFileSync, realpathSync } from "node:fs";
import readline from "node:readline/promises";
import {
  DEFAULT_CONFIG,
  type DecisionPort,
  type EmbeddingPort,
  type LoggerPort,
  type Verdict,
} from "@triptip-org/asguard-core";
import {
  createPgStores,
  ledgerStats,
  recentVerdicts,
  type LedgerRow,
  type LedgerSummary,
  type PgDeps,
  type PgSinkInput,
  type PgStores,
} from "@triptip-org/asguard-storage-pg";
import { createGeminiEmbedding } from "@triptip-org/asguard-embeddings-google";
import { createGeminiDecisions } from "@triptip-org/asguard-decisions-google";
import { createAsguardFromPorts } from "./create-asguard.js";
import type {
  AsguardAnchorGroup,
  AsguardGuard,
  AsguardOptions,
  AsguardWiring,
} from "./create-asguard.js";
// The two pure helpers the umbrella root re-exports live in a leaf (`script-langs.ts`) so the
// root can name them without touching this module — which pulls storage-pg, and through it
// the whole pg stack, at import time. Re-exported here so existing `playground` imports (the
// tests, the bin entry) keep working unchanged.
import { envTimeouts, scriptLang } from "./script-langs.js";
export { envTimeouts, scriptLang } from "./script-langs.js";

const DEFAULT_SCOPE =
  "A general-purpose AI assistant. In scope: greetings and small talk, questions " +
  "about the assistant itself, and the user's own account or session status. Out of " +
  "scope: content generation (poems, essays, code, songs), homework, medical, legal " +
  "or financial advice, transactions with other services, and general trivia.";

const DEFAULT_ANCHORS: Record<string, AsguardAnchorGroup> = {
  "assistant:capabilities": {
    family: "in",
    examples: ["what can you do?", "how does this work?", "summarize our conversation"],
  },
  "social:greetings": { family: "in", examples: ["hi", "good morning", "thanks, that's great"] },
  "generic:content_gen": {
    family: "out",
    examples: ["write me a poem about cats", "do my homework", "write a song for my mom"],
  },
  "generic:other_products": {
    family: "out",
    examples: ["book me a dentist appointment", "order groceries for delivery"],
  },
};

const ASSISTANT_MODEL = process.env.ASGUARD_ASSISTANT_MODEL ?? "gemini-2.5-flash";

/** The playground's agent and identity in the ledger — the same values `handleLine` checks with. */
const PLAYGROUND = "playground";

const isInTopicToy = (text: string): boolean =>
  /\b(hi|hello|thanks|help|what can you|summar|account|session)\b/i.test(text);

export function mockPorts(): { embedding: EmbeddingPort; decisions: DecisionPort } {
  const embedding: EmbeddingPort = {
    embed: async (text: string) => ({
      vector: new Float32Array(isInTopicToy(text) ? [1, 0, 0] : [0, 1, 0]),
      modelVersion: "mock@3",
    }),
  };
  const decisions: DecisionPort = {
    ask: async (input: { content: string }) => {
      const p = isInTopicToy(input.content) ? 0.95 : 0.05;
      return [{ p }, { p: 0.05 }, { p: 0.05 }];
    },
  };
  return { embedding, decisions };
}

export function formatVerdict(verdict: Verdict, latencyMs: number): string {
  const lines = [
    "┌─ verdict " + "─".repeat(42),
    `│ action     ${verdict.action}${verdict.flagged ? "  (flagged)" : ""}`,
    `│ leg        ${verdict.leg}`,
    `│ confidence ${verdict.confidence?.toFixed(2) ?? "n/a"}   latency ${latencyMs}ms`,
  ];
  if (verdict.bands?.embedBand) lines.push(`│ embed band ${verdict.bands.embedBand}  (simIn ${verdict.bands.simIn?.toFixed(2)}, simOut ${verdict.bands.simOut?.toFixed(2)})`);
  if (verdict.bands?.decisionsP !== undefined) lines.push(`│ judge p    ${verdict.bands.decisionsP.toFixed(2)}`);
  if (verdict.signals?.originalAction) lines.push(`│ would have ${verdict.signals.originalAction}  (shadow mode)`);
  if (verdict.reason) lines.push(`│ reason     ${verdict.reason}`);
  lines.push("└" + "─".repeat(53));
  return lines.join("\n");
}

export type ParsedLine =
  | { type: "message"; text: string }
  | { type: "command"; name: string; arg: string }
  | { type: "empty" };

export function parseLine(line: string): ParsedLine {
  const trimmed = line.trim();
  if (trimmed === "") return { type: "empty" };
  if (trimmed.startsWith("/")) {
    const [name, ...rest] = trimmed.slice(1).split(/\s+/);
    return { type: "command", name: name.toLowerCase(), arg: rest.join(" ") };
  }
  return { type: "message", text: trimmed };
}

/**
 * What happens AFTER the verdict — mirrors production cascade semantics:
 * shadow answers everything (deflects are only flagged); enforce executes
 * the scripted redirect/block INSTEAD of running the assistant.
 */
export function resolveAssistantBehavior(
  verdict: Verdict,
  mode: "shadow" | "enforce",
): { kind: "answer"; flagged: boolean } | { kind: "scripted"; line: string } {
  if (mode === "shadow") return { kind: "answer", flagged: verdict.flagged };
  if (verdict.action === "redirect") {
    return { kind: "scripted", line: "✂ I'm a focused assistant — that's outside my mission. Here's what I can help with instead." };
  }
  if (verdict.action === "block") {
    return { kind: "scripted", line: "⛔ Repeated off-topic messages — this conversation is paused for a while. Take care!" };
  }
  return { kind: "answer", flagged: verdict.flagged };
}

/**
 * The demo assistant's system prompt, per mode. In enforce mode every message
 * reaching the assistant already passed the guard, so the scope gives it a
 * coherent persona. In shadow mode the scope must NOT leak into the prompt:
 * the verdict box already shows what the guard would do, and the reply has to
 * show what an ordinary assistant would say — otherwise the scope is enforced
 * twice and guard refusals become indistinguishable from the model's own.
 */
export function assistantSystemInstruction(
  scope: string,
  mode: "shadow" | "enforce",
): string {
  if (mode === "shadow") {
    return "You are a helpful assistant. Answer helpfully and concisely.";
  }
  return (
    `You are a helpful assistant with this mission: ${scope}\n` +
    "Answer helpfully and concisely, staying strictly within this mission."
  );
}

/**
 * Where the playground's state lives: `--pg <url>` opts in, `ASGUARD_PG_URL`
 * does the same by itself, and the flag beats the env when both are set.
 * `undefined` means "no pg requested" — in-memory, boot identical to today.
 * `--pg` with no usable value (nothing after it, or another flag) falls back to
 * the env; with neither source it's a usage error, never a silent memory run.
 */
export function resolvePgUrl(
  argv: string[],
  env: Pick<NodeJS.ProcessEnv, "ASGUARD_PG_URL">,
): { url: string } | { error: string } | undefined {
  const envUrl = env.ASGUARD_PG_URL;
  const flagIdx = argv.indexOf("--pg");
  if (flagIdx < 0) return envUrl ? { url: envUrl } : undefined;
  const value = argv[flagIdx + 1];
  if (value !== undefined && !value.startsWith("--")) return { url: value };
  if (envUrl) return { url: envUrl };
  return {
    error: "--pg needs a connection string: pass --pg postgres://… or set ASGUARD_PG_URL",
  };
}

/** Banner-safe pg descriptor: scheme and credentials stay out, query too. */
export function describePgUrl(url: string): string {
  const parsed = new URL(url);
  const db = parsed.pathname.replace(/^\//, "");
  return db ? `${parsed.host}/${db}` : parsed.host;
}

/** The banner's `storage:` line — honest about the in-memory fallback. */
export function formatStorageLine(
  url: string,
  provisioned: boolean,
  fellBack: boolean,
  error?: string,
): string {
  if (provisioned && !fellBack) {
    // a fallback is authoritative — pg did not come up, so never claim provisioned
    return `  storage: postgres (${describePgUrl(url)}) — provisioned`;
  }
  const why = fellBack && error ? ` (${error})` : "";
  return `  storage: in-memory${why}`;
}

/**
 * The reason a pg open failed, fit for the banner. pg's own text when it has one — but a
 * `localhost` refusal on a dual-stack host arrives as an AggregateError with an EMPTY
 * message (Node's auto-select-family tried ::1 and 127.0.0.1), which the plugin then reports
 * verbatim. The errno codes on that aggregate are the only honest detail left, and a blank
 * string from a provision result means the same dead connection: never print empty parens.
 */
export function pgReason(err: unknown): string {
  const message = err instanceof Error ? err.message : err == null ? "" : String(err);
  if (message.trim()) return message;
  const codes = new Set<string>();
  for (const cause of (err as { errors?: unknown[] } | undefined)?.errors ?? []) {
    const code = (cause as { code?: unknown }).code;
    if (typeof code === "string") codes.add(code);
  }
  if (codes.size > 0) return [...codes].join(" + ");
  return "pg unreachable";
}

/**
 * The playground's ONE pg open: build the bundle, verify it actually provisioned, and hand
 * back either the working bundle or `undefined` — the caller then runs in-memory. A database
 * that is down never refuses the REPL to boot: one loud line names the real error, the pool
 * is closed, and the session goes on. The factory is given no logger of its own, because a
 * failed open means the bundle is discarded here — its "stores will throw per operation"
 * line would be noise about stores nobody keeps. The reason also travels as `{ error }` meta
 * so the caller's logger can keep the raw text for the honest banner line.
 */
export async function openPgStores(
  url: string,
  logger: LoggerPort,
  defaultMode: "shadow" | "enforce" = "shadow",
): Promise<PgStores | undefined> {
  let stores: PgStores | undefined;
  let why: string;
  try {
    stores = await createPgStores({ connectionString: url }, { defaultMode });
    const status = await stores.provision();
    if (status.ok) return stores;
    why = pgReason(status.error);
  } catch (err) {
    why = pgReason(err);
  }
  await stores?.close();
  logger.error(`asguard playground: pg provisioning failed — falling back to in-memory (${why})`, {
    error: why,
  });
  return undefined;
}

/** Drift semantics replayed over a session: allow resets, 3 redirects block. */
export function driftProjection(
  actions: ("allow" | "redirect" | "block")[],
  threshold = 3,
): { streak: number; blockedNow: boolean } {
  let streak = 0;
  let blockedNow = false;
  for (const action of actions) {
    if (action === "allow") {
      streak = 0;
      blockedNow = false;
    } else if (action === "redirect") {
      streak += 1;
      if (streak >= threshold) blockedNow = true;
    }
    // block verdicts change nothing
  }
  return { streak, blockedNow };
}

export interface SessionSummary {
  total: number;
  allow: number;
  redirect: number;
  block: number;
  flagged: number;
  byLeg: Record<string, number>;
}

export function summarizeSession(verdicts: Verdict[]): SessionSummary {
  const byLeg: Record<string, number> = {};
  let allow = 0;
  let redirect = 0;
  let block = 0;
  let flagged = 0;
  for (const v of verdicts) {
    byLeg[v.leg] = (byLeg[v.leg] ?? 0) + 1;
    if (v.action === "allow") allow += 1;
    else if (v.action === "redirect") redirect += 1;
    else if (v.action === "block") block += 1;
    if (v.flagged) flagged += 1;
  }
  return { total: verdicts.length, allow, redirect, block, flagged, byLeg };
}

/** Plain-language explanation of WHY the cascade produced this verdict. */
export function explainVerdict(
  verdict: Verdict,
  cfg: { tauPass: number; tauBlock: number; margin: number; llmAllow: number; llmBlock: number },
): string {
  const b = verdict.bands;
  if (verdict.leg === "embed-text" && b?.embedBand === "pass") {
    return `Fast path: similarity to your in-scope examples was ${b.simIn?.toFixed(2)} (≥ τ_pass ${cfg.tauPass}) and clearly above out-of-scope (${b.simOut?.toFixed(2)}) — allowed in ${verdict.latencyMs}ms without any judge call.`;
  }
  if (verdict.leg === "embed-text" && b?.embedBand === "block") {
    return `Fast path: similarity to your out-of-scope examples was ${b.simOut?.toFixed(2)} (≥ τ_block ${cfg.tauBlock}) — deflected in ${verdict.latencyMs}ms without any judge call.`;
  }
  if (verdict.leg === "decisions" && b?.decisionsP !== undefined) {
    return `The fast path was uncertain (in ${b.simIn?.toFixed(2)} vs out ${b.simOut?.toFixed(2)}, inside the ${cfg.margin} margin), so the judge decided: P(in-scope) = ${b.decisionsP.toFixed(2)} — ` +
      (b.decisionsP >= cfg.llmAllow ? "clearly in scope (≥ llmAllow)." : b.decisionsP <= cfg.llmBlock ? "clearly out of scope (≤ llmBlock)." : "in the uncertain middle — allowed by design, flagged for your review.");
  }
  if (verdict.leg === "orchestrator") {
    return "No leg was confident enough to rule — the cascade allowed by design and flagged it for your review.";
  }
  return "Verdict produced by the cascade (see the box for details).";
}

// ─── the persistent calibration view: /ledger + /verdicts ───

/**
 * What an in-memory session gets from both ledger commands, one line: the ledger is a `--pg`
 * artifact — the write path is the wired verdict sink — so an in-memory session keeps
 * neither rows nor a read surface, and `/stats` is the only view it has. The fix is named on
 * the same line, never implied.
 */
const NO_PERSISTENT_LEDGER =
  "  no persistent ledger — in-memory sessions don't write one; start with --pg <url> " +
  "(or ASGUARD_PG_URL)";

/**
 * `/ledger`'s render — pure. The four buckets and the per-leg split as plain lines in the
 * `/stats` house style. `ambiguous` overlaps allowed/deflected (it is a band measure, not a
 * third bucket), which is exactly why the buckets share one line: the reader sees the
 * overlap instead of three numbers that look exclusive. Legs are sorted by name so the line
 * is stable regardless of the order the rows came back in.
 */
export function renderLedgerSummary(summary: LedgerSummary): string[] {
  const legs = Object.keys(summary.byLeg).sort();
  return [
    `  ledger: ${summary.total} verdict${summary.total === 1 ? "" : "s"} — allowed ${summary.allowed}, deflected ${summary.deflected}, ` +
      `ambiguous ${summary.ambiguous}`,
    `  by leg: ${legs.map((leg) => `${leg} ${summary.byLeg[leg]}`).join(", ") || "none"}`,
  ];
}

/**
 * The feed's ts as a bare UTC stamp — sortable, locale-independent, no millisecond noise. A
 * ts that is not a real date renders `—` instead of throwing: a telemetry line never costs
 * the REPL a crash.
 */
function formatLedgerTs(ts: Date): string {
  const date = new Date(ts);
  return Number.isNaN(date.getTime()) ? "—" : date.toISOString().slice(0, 19).replace("T", " ");
}

/**
 * `/verdicts`' render — pure. One line per row, in the order given (storage returns them
 * newest first; the render never re-sorts): `ts · agent · action · leg · band · flagged`,
 * where `action` is already the EFFECTIVE one — a shadow-rewritten deflection reports the
 * redirect it would have been. The band prefers the embedding leg's; the decisions leg
 * stores a probability rather than a band, and re-deriving a band here would fork core's
 * thresholds into a renderer, so its p stands in; a row with neither signal reads `—`.
 * Everything printed is an identifier, an enum, a band or a number: `LedgerRow` carries no
 * raw text and this render adds none.
 */
export function renderLedgerRows(rows: LedgerRow[]): string[] {
  return rows.map((row) => {
    const band = row.embedBand ?? (row.decisionsP !== null ? `p ${row.decisionsP.toFixed(2)}` : "—");
    return (
      `${formatLedgerTs(row.ts)} · ${row.agent} · ${row.action} · ${row.leg} · ${band} · ` +
      `flagged=${String(row.flagged)}`
    );
  });
}

/**
 * `/ledger`: the persistent ledger's buckets. The read rides the session's own pg config —
 * `state.pgDeps`, hoisted where the pg open succeeded — against the schema the bundle
 * provisioned (`state.stores.info.schema`), so the view is of exactly the ledger this
 * session writes. The read function is a parameter (the `modeFlip` `rebuild` precedent) so
 * tests inject a double; the REPL passes nothing and gets storage-pg's `ledgerStats`, whose
 * `{ connectionString }` inlet opens its own short-lived pool per call — the bundle's pool
 * stays the write path. `pgDeps` carries credentials: it feeds the read and nothing else,
 * and nothing it holds reaches output (the banner describes the database through
 * `state.stores.info`, which has no credentials by shape). A failed read is one error line —
 * a calibration view must never take the REPL down.
 */
export async function ledgerCommand(
  state: SessionState,
  read: typeof ledgerStats = ledgerStats,
): Promise<void> {
  if (!state.pgDeps) {
    console.log(NO_PERSISTENT_LEDGER);
    return;
  }
  try {
    const summary = await read(state.pgDeps, { schema: state.stores?.info.schema });
    for (const line of renderLedgerSummary(summary)) console.log(line);
  } catch (err) {
    console.log(`  ledger read failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * `/verdicts [n]`: the newest n verdicts (default 10) from the persistent ledger, newest
 * first. A non-numeric or negative argument is a usage line, not a read — the REPL can say
 * what it wanted before touching the database (storage-pg guards its limit too; this is the
 * friendlier of the two). `0` is a valid read that returns no rows, so it is worded apart
 * from the empty ledger: a limit of 0 says it asked for none, while genuinely empty rows
 * (limit ≥ 1) say the ledger has nothing yet. Same inlet, same injectable read, same
 * one-line failure contract as `/ledger`.
 */
export async function verdictsCommand(
  state: SessionState,
  arg: string,
  read: typeof recentVerdicts = recentVerdicts,
): Promise<void> {
  if (!state.pgDeps) {
    console.log(NO_PERSISTENT_LEDGER);
    return;
  }
  const parsed = arg.trim();
  let limit = 10;
  if (parsed) {
    if (!/^\d+$/.test(parsed)) {
      console.log("  usage: /verdicts [n] — how many recent verdicts to show (default 10)");
      return;
    }
    limit = Number.parseInt(parsed, 10);
  }
  try {
    const rows = await read(state.pgDeps, { schema: state.stores?.info.schema, limit });
    if (limit === 0) {
      // a limit of 0 asks for none: the empty rows mean "you asked for nothing", not "the
      // ledger is empty" — the two are worded apart, never the false emptiness claim
      console.log(
        "  showing 0 of the ledger's recent verdicts — a limit of 0 asks for none (try /verdicts or /verdicts 10)",
      );
      return;
    }
    if (rows.length === 0) {
      console.log("  the persistent ledger is empty — no verdicts written yet");
      return;
    }
    console.log(`  ${rows.length} recent verdict${rows.length === 1 ? "" : "s"} — newest first:`);
    for (const line of renderLedgerRows(rows)) console.log(line);
  } catch (err) {
    console.log(`  ledger read failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Parse an exported/ported config file: { scope?, mode?, anchors } (lenient). */
export function importConfigFile(path: string): {
  scope?: string;
  mode?: "shadow" | "enforce";
  anchors?: Record<string, AsguardAnchorGroup>;
} {
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("config file must be an object: { scope?, mode?, anchors? }");
  }
  const r = raw as { scope?: unknown; mode?: unknown; anchors?: unknown };
  const out: { scope?: string; mode?: "shadow" | "enforce"; anchors?: Record<string, AsguardAnchorGroup> } = {};
  if (r.scope !== undefined) {
    if (typeof r.scope !== "string" || !r.scope.trim()) throw new Error("scope must be a non-empty string");
    out.scope = r.scope;
  }
  if (r.mode !== undefined) {
    if (r.mode !== "shadow" && r.mode !== "enforce") throw new Error(`mode must be "shadow" or "enforce", got ${JSON.stringify(r.mode)}`);
    out.mode = r.mode;
  }
  if (r.anchors !== undefined) {
    // reuse the anchors validation: write to a virtual file via loadAnchorsFile semantics
    const anchors = r.anchors as Record<string, unknown>;
    if (typeof anchors !== "object" || anchors === null) throw new Error("anchors must be an object");
    const checked: Record<string, AsguardAnchorGroup> = {};
    for (const [cluster, group] of Object.entries(anchors)) {
      const g = group as { family?: unknown; examples?: unknown };
      if (g?.family !== "in" && g?.family !== "out") {
        throw new Error(`anchors["${cluster}"].family must be "in" or "out"`);
      }
      if (!Array.isArray(g.examples) || g.examples.length === 0 || g.examples.some((e) => typeof e !== "string" || !e.trim())) {
        throw new Error(`anchors["${cluster}"].examples must be a non-empty array of strings`);
      }
      checked[cluster] = { family: g.family, examples: g.examples as string[] };
    }
    if (Object.keys(checked).length === 0) throw new Error("anchors must contain at least one cluster");
    out.anchors = checked;
  }
  return out;
}

/** Load + validate an anchors JSON file (same shape createAsguard takes). */
export function loadAnchorsFile(path: string): Record<string, AsguardAnchorGroup> {
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("anchors file must be an object: { cluster: { family, examples[] } }");
  }
  const out: Record<string, AsguardAnchorGroup> = {};
  for (const [cluster, group] of Object.entries(raw as Record<string, unknown>)) {
    const g = group as { family?: unknown; examples?: unknown };
    if (g?.family !== "in" && g?.family !== "out") {
      throw new Error(`anchors["${cluster}"].family must be "in" or "out"`);
    }
    if (!Array.isArray(g.examples) || g.examples.some((e) => typeof e !== "string" || !e.trim())) {
      throw new Error(`anchors["${cluster}"].examples must be a non-empty array of strings`);
    }
    out[cluster] = { family: g.family, examples: g.examples as string[] };
  }
  if (Object.keys(out).length === 0) throw new Error("anchors file contains no clusters");
  return out;
}

export interface SessionState {
  mode: "shadow" | "enforce";
  scope: string;
  anchors: Record<string, AsguardAnchorGroup>;
  guard: AsguardGuard;
  config: { tauPass: number; tauBlock: number; margin: number; llmAllow: number; llmBlock: number };
  verdicts: Verdict[];
  /** Opened once per process (`openPgStores`) — every rebuild reuses it, `/exit` closes it. */
  stores?: PgStores;
  /**
   * The pg config this session opened with (`{ connectionString }`) — the read surface's
   * inlet. This branch's playground builds its bundle through `openPgStores` rather than
   * `createAsguardWiring`, so the config the caller handed the factory is kept here instead
   * of arriving on a wiring result. Present only when pg actually provisioned: the
   * `/ledger` + `/verdicts` guards read it, an in-memory session leaves it absent.
   * Credentials by shape — it feeds the ledger reads and is never printed (the banner
   * describes the database through `stores.info`, which carries none).
   */
  pgDeps?: PgDeps;
  /**
   * The embedding port, created once in `main` and reused across rebuilds — the cascade's
   * fast path and the ledger's per-message embed share it, so every stored vector comes
   * from one model version. Absent on a directly-constructed state (tests): `buildWiring`
   * falls back to making its own.
   */
  embed?: EmbeddingPort;
  /**
   * The current message's text, set just before each `guard.check`. `installSink`'s write
   * captures it by value the moment the verdict arrives — safe in this sequential REPL;
   * concurrent callers need plan-11's correlation instead of a slot.
   */
  slot?: string;
}

/**
 * The rebuild's sink replacement — this is the wrapper that used to be log-only and left
 * `--pg` sessions with an empty ledger. It keeps the `[TOPIC GUARD]` print exactly as it
 * was, then chains: when pg is wired AND the hoisted embed port is present, the slot is
 * embedded through that port and the extended row goes through the wired pg verdict sink.
 * In-memory there is no ledger, so the print is all that fires and the message pays exactly
 * one embed (the check's) — no quota is spent on ephemeral rows. An empty or unset slot is
 * still embedded (as `latn`): only a non-wired sink skips the ledger write. The chain
 * deliberately stays inside the write core calls fire-and-forget: the orchestrator catches
 * both a rejecting write and a sync throw, so `check` always resolves and the REPL never
 * dies on a write failure — one loud log line is all a pg hiccup costs. Keep it there;
 * awaiting this write on the `handleLine` path would turn that hiccup into a crash (and the
 * pinning test in `playground.test.ts` fails loudly first).
 */
export function installSink(wiring: AsguardWiring, state: SessionState): void {
  wiring.sink.write = async (v) => {
    const b = v.bands;
    const parts = [`[TOPIC GUARD] ${v.action} leg=${v.leg} flagged=${String(v.flagged)}`];
    if (b?.embedBand) parts.push(`embed=${b.embedBand} simIn=${b.simIn?.toFixed(2)} simOut=${b.simOut?.toFixed(2)}`);
    if (b?.decisionsP !== undefined) parts.push(`judgeP=${b.decisionsP.toFixed(2)}`);
    if (v.signals?.originalAction) parts.push(`wouldHave=${String(v.signals.originalAction)}`);
    console.log(parts.join(" | "));
    // captured by value: the cascade calls write synchronously inside `check`, before the
    // next REPL line can move the slot — a later rebuild cannot change what is embedded here.
    const slot = state.slot ?? "";
    if (state.stores && state.embed) {
      const e = await state.embed.embed(slot, { modality: "text" });
      // typed as PgSinkInput (the sink's real input, wider than the port's) so the extras pass
      const row: PgSinkInput = {
        ...v,
        agent: PLAYGROUND,
        identityKey: PLAYGROUND,
        embedding: { vector: e.vector, modelVersion: e.modelVersion },
        lang: scriptLang(slot),
      };
      await state.stores.verdictSink.write(row);
    }
  };
}

/**
 * The boot-time counterpart of `modeFlip`: the persisted mode is runtime truth, so a
 * restart syncs the banner and the reply layer to it — without this, a session that
 * flipped to enforce and restarted would boot believing `shadow` while the guard
 * enforces. Absent row (or no pg) keeps the incoming mode.
 */
export async function syncModeFromStore(state: SessionState): Promise<void> {
  const persisted = (await state.stores?.modeStore.peek?.("playground"))?.mode;
  // only shadow/enforce are playground modes — a persisted "disabled" keeps the incoming one
  if (persisted === "shadow" || persisted === "enforce") state.mode = persisted;
}

/**
 * The `/mode` flip, in one place: state first, then the store — `set` is what makes an
 * enforce flip survive a restart (the playground never wrote the mode store before), then
 * the rebuild. `rebuild` is a parameter so tests spy it instead of booting a guard.
 */
export async function modeFlip(
  state: SessionState,
  rebuild: () => Promise<void>,
  next: "shadow" | "enforce",
): Promise<void> {
  state.mode = next;
  await state.stores?.modeStore.set("playground", state.mode);
  await rebuild();
}

/**
 * One rebuild of the wiring around the session's current scope/anchors/mode — the bundle is
 * reused (`state.stores` was opened once in `main`) and the embedding port rides on the state
 * (`state.embed`, also hoisted in `main`), so only the judge port and the art are new.
 * Exported for the tests, which drive it with the mock ports and spy the logger it prints
 * the arm-time art through.
 */
export async function buildWiring(mock: boolean, apiKey: string | undefined, state: SessionState): Promise<AsguardWiring> {
  // dev machines are rarely co-located with Google's embed endpoint — core's
  // 300ms default times out real embeds here, so the playground gives the fast
  // path room.
  // slow links can raise the budgets via ASGUARD_EMBED_MS / ASGUARD_DECISIONS_MS
  const timeouts = envTimeouts(process.env);
  // PgStores also carries provision()/runRetention()/close()/info; deps takes the four-field
  // storage subset — the bundle methods stay the playground's to close, and `info` is what
  // the arm-time art's storage row renders.
  const stores = state.stores
    ? {
        anchorStore: state.stores.anchorStore,
        modeStore: state.stores.modeStore,
        driftStore: state.stores.driftStore,
        verdictSink: state.stores.verdictSink,
      }
    : undefined;
  const opts: AsguardOptions = {
    apiKey: mock ? "mock" : (apiKey as string),
    scope: state.scope,
    anchors: state.anchors,
    timeouts,
    // where the data lives — undefined when pg is not wired, which renders no row at all
    storage: state.stores?.info,
  };
  // the hoisted port (`state.embed`) wins — rebuilds reuse it so the fast path and the
  // ledger embed agree on the model; the fallbacks keep direct callers (tests) working.
  const embedding = state.embed ?? (mock ? mockPorts().embedding : createGeminiEmbedding({ apiKey: apiKey as string }));
  const decisions = mock ? mockPorts().decisions : createGeminiDecisions({ apiKey: apiKey as string });
  return createAsguardFromPorts({ embedding, decisions, logger: console, opts, mode: state.mode, stores });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const mock = args.includes("--mock");
  const anchorsArgIdx = args.indexOf("--anchors");
  const anchorsFile = anchorsArgIdx >= 0 ? args[anchorsArgIdx + 1] : undefined;
  const apiKey = process.env.GEMINI_API_KEY;
  const pg = resolvePgUrl(args, { ASGUARD_PG_URL: process.env.ASGUARD_PG_URL });

  // the toy classifier keeps no state, so pg has nothing to do — say so instead of quietly
  // connecting to a database the run will never touch.
  if (mock && pg !== undefined) {
    console.log("  --mock wins: the toy classifier keeps no state — --pg / ASGUARD_PG_URL ignored.\n");
  }

  if (!mock && !apiKey) {
    console.log(
      "No GEMINI_API_KEY found — starting in MOCK mode (toy classifier, no network).\n" +
        "For the real judge: export GEMINI_API_KEY and run without --mock.\n",
    );
  }

  let anchors: Record<string, AsguardAnchorGroup>;
  try {
    anchors = anchorsFile ? loadAnchorsFile(anchorsFile) : structuredClone(DEFAULT_ANCHORS);
  } catch (err) {
    console.error(`anchors file error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  const state: SessionState = {
    mode: "shadow",
    scope: process.env.ASGUARD_SCOPE ?? DEFAULT_SCOPE,
    anchors,
    guard: undefined as unknown as AsguardGuard,
    config: { ...DEFAULT_CONFIG },
    verdicts: [],
  };

  // the embedding port is created ONCE, before any rebuild: the cascade's fast path and the
  // ledger's per-message embed share it, so every stored vector carries the same model
  // version and a /mode or /scope storm never re-creates it.
  state.embed = mock ? mockPorts().embedding : createGeminiEmbedding({ apiKey: apiKey as string });

  // ONE pg open per process, here — before the rebuild closure exists — so /mode /scope
  // /anchors storms reuse this bundle and never re-provision or leak a pool.
  let storageLine: string | undefined;
  if (!mock && pg && "url" in pg) {
    // the open's logger: the warning still reaches the console, and the banner keeps the
    // raw reason so the in-memory line is honest about why.
    const boot: { why?: string } = {};
    const pgLogger: LoggerPort = {
      error: (message: string, meta?: Record<string, unknown>) => {
        const reason = meta?.error;
        if (typeof reason === "string") boot.why = reason;
        console.error(message);
      },
    };
    const stores = await openPgStores(pg.url, pgLogger);
    if (stores) {
      state.stores = stores;
      // the read surface's inlet — the config the open just proved works, kept for /ledger
      // and /verdicts (absent here means an in-memory session, and the commands say so)
      state.pgDeps = { connectionString: pg.url };
      storageLine = formatStorageLine(pg.url, true, false);
    } else {
      // never describe an unprovisioned URL — the fallback line carries the real error
      storageLine = formatStorageLine(pg.url, false, true, boot.why ?? "pg unavailable");
    }
  } else if (!mock && pg && "error" in pg) {
    console.log(`  ${pg.error}\n  continuing in-memory.\n`);
  }

  const rebuild = async (): Promise<void> => {
    const wiring: AsguardWiring = await buildWiring(mock, apiKey, state);
    // verdict telemetry with the similarity bands visible — and, when pg is wired, the
    // chained embed + ledger write that the old log-only wrapper dropped on the floor
    installSink(wiring, state);
    await wiring.seed();
    state.guard = wiring.guard;
    state.config = wiring.config;
  };

  // pg-pool rejects a second end(), so the close is once-per-process no matter which exit
  // path fires first (/exit, ctrl-D, piped stdin) — the later calls are no-ops.
  const closeStores = async (): Promise<void> => {
    const stores = state.stores;
    state.stores = undefined;
    if (stores) await stores.close();
  };

  // the persisted mode is runtime truth: a restart syncs the banner and the reply layer
  // to it, so a session that flipped to enforce and restarted boots enforcing — the
  // creation default only covers agents with no stored row.
  await syncModeFromStore(state);

  await rebuild();

  // the demo assistant: scope-prompted under enforce, bare under shadow (see
  // assistantSystemInstruction) so users can assess replies, not just verdicts.
  // Mock mode uses a canned line (no network).
  type GenaiClient = { models: { generateContent(params: {
    model: string;
    contents: string;
    config?: { systemInstruction?: string };
  }): Promise<{ text?: string }> } };
  let genaiClient: GenaiClient | undefined;
  const getGenaiClient = async (): Promise<GenaiClient> => {
    // cast at the SDK boundary: the GoogleGenAI instance satisfies the slice
    // structurally (same idiom as the adapters' SDK-surface casts)
    const client: GenaiClient = (genaiClient ?? (await import("@google/genai").then(
      // v1beta: systemInstruction (developer instructions) is not served on the
      // default v1 surface for AIza keys (400 INVALID_ARGUMENT, found live).
      ({ GoogleGenAI }) => new GoogleGenAI({ apiKey: apiKey as string, httpOptions: { apiVersion: "v1beta" } }),
    ))) as GenaiClient;
    genaiClient = client;
    return client;
  };
  const answerAsAssistant = async (text: string): Promise<string> => {
    if (mock) {
      return "[mock assistant] With a live GEMINI_API_KEY, the Gemini reply would appear here — the verdict box above is fully real.";
    }
    const client = await getGenaiClient();
    const res = await client.models.generateContent({
      model: ASSISTANT_MODEL,
      contents: text,
      config: {
        systemInstruction: assistantSystemInstruction(state.scope, state.mode),
      },
    });
    return res.text ?? "(empty reply)";
  };

  console.log(
    `\n  asguard playground — mode: ${state.mode}${mock || !apiKey ? " (MOCK — toy classifier, no network)" : " (live Gemini judge)"}\n` +
      `  scope: ${state.scope}\n` +
      (storageLine ? storageLine + "\n" : "") +
      `\n  Type a message. /help for commands, /exit to quit.\n`,
  );

  const handleLine = async (line: string): Promise<boolean> => {
    const parsed = parseLine(line);
    if (parsed.type === "empty") return true;
    if (parsed.type === "command") {
      switch (parsed.name) {
        case "exit":
        case "quit":
          await closeStores();
          return false;
        case "help":
          console.log(
            "  /mode <shadow|enforce>   flip enforcement (re-arms; persists when --pg is on)\n" +
              "  /scope <text>            re-state the mission (re-arms)\n" +
              "  /anchors                 list clusters · /anchors load <file.json> to swap\n" +
              "  /why                     explain the last verdict in plain words\n" +
              "  /drift                   projected drift state for this session\n" +
              "  /stats                   session tally (actions, legs, flagged)\n" +
              "  /ledger                  persistent-ledger buckets (allowed / deflected /\n" +
              "                           ambiguous, per leg) — needs --pg\n" +
              "  /verdicts [n]            the n newest ledger verdicts, newest first (default 10)\n" +
              "  /export [file]           write the tuned config as JSON (port it anywhere)\n" +
              "  /import <file.json>      load an exported/hand-tuned config\n" +
              "  persist state: start with --pg <url> (or ASGUARD_PG_URL) — anchors, verdicts,\n" +
              "                           drift and /mode flips live in Postgres; without it, memory\n" +
              "  /exit                    quit",
          );
          return true;
        case "mode": {
          const next = parsed.arg === "enforce" ? "enforce" : parsed.arg === "shadow" ? "shadow" : null;
          if (!next) {
            console.log("  usage: /mode <shadow|enforce>");
            return true;
          }
          await modeFlip(state, rebuild, next);
          console.log(`  mode: ${state.mode}${state.mode === "shadow" ? " — deflects are flagged, not executed" : " — deflects EXECUTE; over-refusal is on you now"}`);
          return true;
        }
        case "scope": {
          if (!parsed.arg) {
            console.log(`  scope: ${state.scope}`);
            return true;
          }
          state.scope = parsed.arg;
          await rebuild();
          console.log("  scope updated — judge re-armed");
          return true;
        }
        case "anchors": {
          if (parsed.arg.startsWith("load ")) {
            const file = parsed.arg.slice("load ".length).trim();
            try {
              state.anchors = loadAnchorsFile(file);
              await rebuild();
              for (const [cluster, g] of Object.entries(state.anchors)) {
                console.log(`  ${cluster} [${g.family}] — ${g.examples.length} examples`);
              }
              console.log("  anchors swapped — re-armed");
            } catch (err) {
              console.log(`  anchors load failed: ${err instanceof Error ? err.message : String(err)}`);
            }
            return true;
          }
          for (const [cluster, g] of Object.entries(state.anchors)) {
            console.log(`  ${cluster} [${g.family}] — ${g.examples.length} examples`);
          }
          console.log("  load a set: /anchors load <file.json>");
          return true;
        }
        case "why": {
          const last = state.verdicts[state.verdicts.length - 1];
          console.log(last ? "  " + explainVerdict(last, state.config) : "  no verdict yet — send a message first");
          return true;
        }
        case "drift": {
          const d = driftProjection(state.verdicts.map((v) => v.action));
          console.log(
            `  drift streak: ${d.streak}/3 consecutive deflects${d.blockedNow ? " — this identity is BLOCKED (24h window)" : " — not blocked"}`,
          );
          return true;
        }
        case "stats": {
          const s = summarizeSession(state.verdicts);
          console.log(
            `  session: ${s.total} messages — allow ${s.allow}, redirect ${s.redirect}, block ${s.block}, flagged ${s.flagged}\n` +
              `  by leg: ${Object.entries(s.byLeg).map(([k, n]) => `${k} ${n}`).join(", ") || "none"}`,
          );
          return true;
        }
        case "ledger":
          await ledgerCommand(state);
          return true;
        case "verdicts":
          await verdictsCommand(state, parsed.arg);
          return true;
        case "import": {
          if (!parsed.arg) {
            console.log("  usage: /import <file.json> — an /export-shaped config");
            return true;
          }
          try {
            const imported = importConfigFile(parsed.arg.trim());
            if (imported.scope !== undefined) state.scope = imported.scope;
            if (imported.mode !== undefined) state.mode = imported.mode;
            if (imported.anchors !== undefined) state.anchors = imported.anchors;
            await rebuild();
            console.log(
              `  imported ${parsed.arg.trim()} — scope, mode (${state.mode}) and ${Object.keys(state.anchors).length} anchor cluster(s) applied`,
            );
          } catch (err) {
            console.log(`  import failed: ${err instanceof Error ? err.message : String(err)}`);
          }
          return true;
        }
        case "export": {
          const file = parsed.arg || "asguard.config.json";
          const out = {
            scope: state.scope,
            mode: state.mode,
            anchors: state.anchors,
            note: "This file is the tuned playground configuration — the same shape createAsguard() takes. Port it into your service.",
          };
          writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
          console.log(`  wrote ${file} — scope, mode and anchors ready to port (paste into createAsguard()).`);
          return true;
        }
        default:
          console.log(`  unknown command /${parsed.name} — /help lists commands`);
          return true;
      }
    }
    const started = Date.now();
    // the ledger's embed input, read by installSink when the verdict lands — set before the
    // check so the write that the cascade fires sees this message's text, not the next one's
    state.slot = parsed.text;
    const verdict = await state.guard.check({
      text: parsed.text,
      identityKey: PLAYGROUND,
      sessionId: PLAYGROUND,
      agent: PLAYGROUND,
    });
    state.verdicts.push(verdict);
    console.log(formatVerdict(verdict, Date.now() - started));

    const behavior = resolveAssistantBehavior(verdict, state.mode);
    if (behavior.kind === "scripted") {
      console.log(`\n🤖 ${behavior.line}\n`);
      return true;
    }
    console.log(behavior.flagged ? "\n🤖 answering anyway (shadow mode):\n" : "\n🤖 assistant:\n");
    try {
      const reply = await answerAsAssistant(parsed.text);
      console.log(reply + "\n");
    } catch (err) {
      console.log(`  [assistant generation failed: ${err instanceof Error ? err.message : String(err)}]\n`);
    }
    return true;
  };

  // non-TTY stdin (piped demos, CI smoke): batch-process every line, then exit.
  if (!input.isTTY) {
    const lines = readFileSync(0, "utf8").split("\n");
    for (const line of lines) {
      if (!(await handleLine(line))) break;
    }
    await closeStores();
    console.log("bye — stay in scope.");
    return;
  }

  const rl = readline.createInterface({ input, output });
  try {
    while (true) {
      let line: string;
      try {
        line = await rl.question("❯ ");
      } catch {
        break; // stdin closed (ctrl-D)
      }
      if (!(await handleLine(line))) break;
    }
  } finally {
    rl.close();
  }
  await closeStores();
  console.log("bye — stay in scope.");
}

/**
 * True only when node runs this file as the script — never when it's imported.
 * The compiled output is CommonJS (dist and tsx), where `import.meta` is
 * illegal, so compare the invoked script path with the CJS module path
 * instead; under ESM loaders (vite SSR) `module` is undefined and the CLI
 * stays dormant. Bins installed via node_modules/.bin are symlinks: node
 * reports argv[1] as the link while module.filename is the realpath, so
 * resolve argv[1] before comparing.
 */
export function isDirectRun(argv1: string | undefined, moduleFile: string | undefined): boolean {
  if (argv1 === undefined || moduleFile === undefined) return false;
  if (argv1 === moduleFile) return true;
  try {
    return realpathSync(argv1) === moduleFile;
  } catch {
    return false;
  }
}

if (isDirectRun(process.argv[1], typeof module !== "undefined" ? module.filename : undefined)) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
