import { Pool } from "pg";
import type {
  AnchorFilter, GuardMode, LoggerPort, StoresBundle, VerdictSink,
} from "@triptip-org/asguard-core";
import { AsguardPgError } from "./error";
import { createPgAnchorStore } from "./pg-anchor-store";
import { createPgDriftStore } from "./pg-drift-store";
import { createPgModeStore } from "./pg-mode-store";
import { createPgVerdictSink } from "./pg-verdict-sink";
import { runRetention } from "./retention";
import { provisionStores, type ProvisionResult } from "./schema";

/**
 * The factory every asguard deployment calls to put its storage on Postgres. It owns the
 * pool unless the caller brought one, provisions the schema (idempotently) at construction,
 * and NEVER lets a provisioning failure abort boot: a database that is down, mid-migration,
 * or missing pgvector yields a store bundle that logs the failure and reports it through
 * `provision()` — the per-operation stores surface whatever is actually wrong when they are
 * used, which is the moment an operator is looking at the right thing.
 *
 * Pool ownership is the one lifetime rule: a pool the factory created is ended by `close()`;
 * an injected pool is used exactly as given (never configured, never ended) because the
 * caller may share it with other code.
 */
export type PgDeps = { connectionString: string } | { pool: Pool };

export interface PgStoresOpts {
  /**
   * Absent or true → the verdicts ledger is provisioned; `false` withholds it entirely (no
   * table, no index, a quiet no-op sink) and emits one boot line — via `logger` — saying
   * calibration data will not accumulate.
   */
  telemetry?: boolean;
  /** Receives the boot-time provisioning failure. Absent → failures are swallowed silently. */
  logger?: LoggerPort;
  /** Mode fallback for agents with no override (absent → core's "shadow" ship-state). */
  defaultMode?: GuardMode;
  /** Narrows every anchor load to the corpus/model versions the consumer's legs expect. */
  anchorFilter?: AnchorFilter;
}

export interface PgStores extends StoresBundle {
  /** Re-runs the DDL idempotently; reports the status, never throws, never logs. */
  provision(): Promise<ProvisionResult>;
  /**
   * Deletes verdicts older than the window (default 30 days) and reports the count. Delegates
   * to the standalone `runRetention` — the consumer schedules the call; the bundle just
   * carries it so the pool the factory owns is the pool the job runs on.
   */
  runRetention(opts?: { verdictsDays?: number }): Promise<{ deleted: number }>;
  /** Ends the pool ONLY if the factory created it; an injected pool stays open. */
  close(): Promise<void>;
}

/** When no logger arrives, provisioning failures stay silent — the boot contract holds. */
const QUIET_LOGGER: LoggerPort = { error: () => {} };

/**
 * The sink telemetry:false ships: writes resolve and land nowhere, logging nothing per write.
 * It is quiet by design rather than by accident — the ledger it would feed is exactly what
 * `telemetry: false` withholds, so a write must not fail and must not complain about a table
 * that was deliberately never created.
 */
const QUIET_SINK: VerdictSink = { write: async () => {} };

const PROVISION_FAILED =
  "asguard storage-pg: provisioning failed — stores will throw per operation";

/** The one boot line `telemetry: false` owes the operator: the ledger is off, by choice. */
const TELEMETRY_DISABLED =
  "asguard storage-pg: telemetry disabled — verdicts are not stored, calibration data will not accumulate";

const OWNED_POOL_OPTIONS = { statement_timeout: 5000 } as const;

export async function createPgStores(deps: PgDeps, opts: PgStoresOpts = {}): Promise<PgStores> {
  const ownsPool = !("pool" in deps);
  // Only the connectionString-only shape can be missing credentials — a pool key is a
  // credential in itself, blank or not. Absent, a non-string, or blank after trimming all
  // count as missing: loud at boot (this throw is the ONE throw the factory performs).
  const given = ownsPool ? deps.connectionString : "";
  const missing = typeof given !== "string" || given.trim() === "";
  if (ownsPool && missing) {
    throw new AsguardPgError(
      "MISSING_CREDENTIALS",
      "no Postgres credentials — pass { connectionString } or { pool }",
    );
  }

  const pool = ownsPool
    ? new Pool({ connectionString: given, ...OWNED_POOL_OPTIONS })
    : deps.pool;

  const telemetry = opts.telemetry !== false;

  // Fully pg: every store in the bundle is a real pg store, and nothing here falls back to a
  // memory reference. `telemetry: false` is the one exception, and it withholds the sink
  // rather than substituting another writer — the ledger is not provisioned, so its sink is
  // the quiet no-op (writes resolve, land nowhere, log nothing).
  const stores: PgStores = {
    anchorStore: createPgAnchorStore(pool, { anchorFilter: opts.anchorFilter }),
    modeStore: createPgModeStore(pool, { defaultMode: opts.defaultMode }),
    driftStore: createPgDriftStore(pool),
    verdictSink: telemetry ? createPgVerdictSink(pool) : QUIET_SINK,
    provision: () => provisionStores(pool, { telemetry }),
    runRetention: (retentionOpts) => runRetention(pool, retentionOpts),
    close: async () => {
      if (ownsPool) await pool.end();
    },
  };

  // The design's telemetry constraint: opting out must be VISIBLE. The sink stays quiet and
  // the ledger is never created, but boot emits this one line — so an operator reading the
  // boot output can tell a chosen silence from a broken sink when no calibration data shows
  // up. One line, once, at construction; silent for a no-logger caller, like every other
  // line this factory emits.
  if (!telemetry) {
    (opts.logger ?? QUIET_LOGGER).error(TELEMETRY_DISABLED);
  }

  // Provision at boot, but never from a throwing path: a cold database is a normal state,
  // and `provision()` exists precisely so the caller can check and retry. The provisioner
  // REPORTS rather than throws — `{ ok: false, error }` — so the failure is read off the
  // result; the try/catch is the belt for anything else the boot path could raise.
  let booted: ProvisionResult;
  try {
    booted = await provisionStores(pool, { telemetry });
  } catch (err) {
    booted = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (!booted.ok) {
    (opts.logger ?? QUIET_LOGGER).error(PROVISION_FAILED, { error: booted.error });
  }

  return stores;
}
