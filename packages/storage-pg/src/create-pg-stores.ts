import { Pool } from "pg";
import {
  createMemoryStores, type AnchorFilter, type GuardMode, type LoggerPort, type StoresBundle,
} from "@triptip-org/asguard-core";
import { AsguardPgError } from "./error";
import { createPgAnchorStore } from "./pg-anchor-store";
import { createPgDriftStore } from "./pg-drift-store";
import { createPgModeStore } from "./pg-mode-store";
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
  /** Absent or true → the verdicts ledger is provisioned; `false` withholds it entirely. */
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
   * Deletes verdicts older than the window. Task 9 implements the body — the interface is
   * stable now so wiring and tests can be written against it.
   */
  runRetention(opts?: { verdictsDays?: number }): Promise<{ deleted: number }>;
  /** Ends the pool ONLY if the factory created it; an injected pool stays open. */
  close(): Promise<void>;
}

/** When no logger arrives, provisioning failures stay silent — the boot contract holds. */
const QUIET_LOGGER: LoggerPort = { error: () => {} };

const PROVISION_FAILED =
  "asguard storage-pg: provisioning failed — stores will throw per operation";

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

  // The verdict sink is the last interim memory reference (Task 8). Shipping it keeps the
  // bundle complete (and the factory honest about it) from Task 4 onward, so wiring code
  // that consumes a PgStores compiles unchanged; anchors are real pg as of Task 7, modes
  // and drift as of Task 6.
  const interim: StoresBundle = createMemoryStores();

  const stores: PgStores = {
    ...interim,
    anchorStore: createPgAnchorStore(pool, { anchorFilter: opts.anchorFilter }),
    modeStore: createPgModeStore(pool, { defaultMode: opts.defaultMode }),
    driftStore: createPgDriftStore(pool),
    provision: () => provisionStores(pool, { telemetry }),
    runRetention: async () => ({ deleted: 0 }),
    close: async () => {
      if (ownsPool) await pool.end();
    },
  };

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
