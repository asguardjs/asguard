import { Pool, type PoolConfig } from "pg";
import type {
  AnchorFilter, GuardMode, LoggerPort, StoresBundle, VerdictSink,
} from "@asguardjs/asguard-core";
import { AsguardPgError } from "./error";
import { createPgAnchorStore } from "./pg-anchor-store";
import { createPgDriftStore } from "./pg-drift-store";
import { createPgModeStore } from "./pg-mode-store";
import { createPgFailModeStore } from "./pg-fail-mode-store";
import { createPgThresholdStore } from "./pg-threshold-store";
import { createPgVerdictSink } from "./pg-verdict-sink";
import { runRetention } from "./retention";
import {
  assertSchemaName, DEFAULT_PG_SCHEMA, provisionStores, type ProvisionResult,
} from "./schema";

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
   * The Postgres schema asguard's five tables live under — `"asguard"` unless named. They
   * never touch `public`, so they coexist with the consumer's own tables under one schema,
   * and the schema must be a plain identifier (`/^[A-Za-z_][A-Za-z0-9_]*$/`, because it is
   * interpolated into statement text): anything else throws a plain `Error` at construction,
   * before any connection is opened — a caller-config error, not a transport failure, and
   * never a new `AsguardPgError` code.
   */
  schema?: string;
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

/**
 * Where the data lives, as data — the factory's own answer to "which database am I writing
 * to?", derived at construction from the connection string (or the injected pool's config)
 * and the resolved schema. It is what the config art's `storage` row renders.
 *
 * Credentials are absent BY SHAPE: there is no user, no password, and no place a URL could
 * hide in — the same discipline as the playground's `describePgUrl`, which is what makes the
 * field safe to print, log, or serialize. `JSON.stringify(info)` is the proof, and it is
 * pinned by a test rather than asserted here.
 */
export interface PgStorageInfo {
  /** Constant `"pg"` — the label the config art renders the row with. */
  kind: "pg";
  /** Hostname from the connection string (`localhost` when the pool was configured without one). */
  host: string;
  /** Port from the connection string — pg's own default, 5432, when the URL omits one. */
  port: number;
  /** Database name (the URL path minus its leading slash); query strings never reach it. */
  database: string;
  /** The schema the bundle was constructed with — `"asguard"` unless named. */
  schema: string;
}

export interface PgStores extends StoresBundle {
  /** Where the data lives — host, port, database, schema. No credentials, by shape. */
  readonly info: PgStorageInfo;
  /** Re-runs the DDL idempotently; reports the status, never throws, never logs. */
  provision(): Promise<ProvisionResult>;
  /**
   * Deletes verdicts older than the window (default 30 days) and reports the count. Delegates
   * to the standalone `runRetention` — the consumer schedules the call; the bundle just
   * carries it so the pool the factory owns is the pool the job runs on, and the schema the
   * factory provisioned is the schema the job deletes from (the standalone function takes a
   * `schema` option; a bundle does not — the ledger lives where `schema` put it).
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

/** pg's own connection defaults — the URL's job when it omits a field. */
const PG_DEFAULT_HOST = "localhost";
const PG_DEFAULT_PORT = 5432;

/**
 * `PgStorageInfo` from the pool's config. The connection string is the primary source: a URL
 * gives host, port (5432 when the URL omits one) and database (the path minus its slash), and
 * a query string like `?sslmode=disable` is transport business that lands in no field. A
 * string that is not a URL at all does NOT throw — pg tolerates it at construction and fails
 * per operation, and boot must not start failing on configuration any more than it does on a
 * down database — so the derivation falls back to the config's own fields and pg's defaults
 * (the database defaults to the user name, exactly as a libpq client resolves it). Either
 * way the shape stays five fields: no credential ever has anywhere to go.
 */
function pgStorageInfo(
  cfg: Pick<PoolConfig, "connectionString" | "host" | "port" | "database" | "user">,
  schema: string,
): PgStorageInfo {
  if (cfg.connectionString) {
    try {
      const parsed = new URL(cfg.connectionString);
      return {
        kind: "pg",
        host: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : PG_DEFAULT_PORT,
        database: parsed.pathname.replace(/^\//, ""),
        schema,
      };
    } catch {
      // not a URL — the fields below are the honest residue; nothing throws at boot
    }
  }
  return {
    kind: "pg",
    host: cfg.host ?? PG_DEFAULT_HOST,
    port: cfg.port ?? PG_DEFAULT_PORT,
    database: cfg.database ?? cfg.user ?? "",
    schema,
  };
}

export async function createPgStores(deps: PgDeps, opts: PgStoresOpts = {}): Promise<PgStores> {
  // The schema guard is the FIRST thing construction does — before the pool exists, before
  // any credential is read, before a line is logged — because the schema name rides inside
  // every statement this bundle will ever run, and a name that is not a plain identifier is
  // a configuration error the caller should hear about in their own process.
  const schema = opts.schema ?? DEFAULT_PG_SCHEMA;
  assertSchemaName(schema);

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
    // an owned pool is described by the connection string it was built from; an injected one
    // by its own config (`pool.options`), because that is the connection it will actually open
    info: pgStorageInfo(
      ownsPool ? { connectionString: given } : pool.options,
      schema,
    ),
    anchorStore: createPgAnchorStore(pool, { anchorFilter: opts.anchorFilter, schema }),
    modeStore: createPgModeStore(pool, { defaultMode: opts.defaultMode, schema }),
    driftStore: createPgDriftStore(pool, { schema }),
    // The bands are provisioned like modes and drift — always, never telemetry-gated — so the
    // bundle carries the real store even when the ledger is withheld.
    thresholdStore: createPgThresholdStore(pool, { schema }),
    // the operator's fail-mode switch. Provisioned like modes and drift — always, never
    // telemetry-gated — because it is a control, not a record.
    failModeStore: createPgFailModeStore(pool, { schema }),
    verdictSink: telemetry ? createPgVerdictSink(pool, { schema }) : QUIET_SINK,
    provision: () => provisionStores(pool, { telemetry, schema }),
    runRetention: (retentionOpts) => runRetention(pool, { ...retentionOpts, schema }),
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
  // and `provision()` exists precisely so the caller can check and retry. The never-aborts
  // invariant lives in the provisioner itself — `runSteps` catches every statement failure
  // and returns it — so boot awaits the result directly and reads the failure off it
  // (`{ ok: false, error }`), reporting the one boot line and carrying on.
  const booted = await provisionStores(pool, { telemetry, schema });
  if (!booted.ok) {
    (opts.logger ?? QUIET_LOGGER).error(PROVISION_FAILED, { error: booted.error });
  }

  return stores;
}
