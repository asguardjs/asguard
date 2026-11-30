// The DDL contract, exercised against a real Postgres: every statement is idempotent
// (re-running provision is a no-op, never an error), the telemetry block is gated, and a
// database without pgvector fails LOUD but SOFT — a `{ ok: false, error }`, never a throw.
//
// Each case runs against its own throwaway database rather than dropping tables in the
// shared test database: the DDL semantics deserve a clean slate, and vitest runs test
// FILES in parallel, so a shared database would let one file's DROP race another's CREATE.
//
// The "missing pgvector" case needs a server that genuinely lacks the extension: the
// pgvector image installs the extension's files server-wide, so EVERY database on it can
// `CREATE EXTENSION vector` and no amount of fresh databases reproduces the absence. The
// case therefore reads a second connection string from ASGUARD_PG_NOEXT_URL and, when it
// is unset, skips with a loud line (same convention as pg-harness) rather than faking a
// pass. One-liner for the second server:
//   docker run -d -e POSTGRES_PASSWORD=asguard -p 5434:5432 postgres:17
import { expect, it } from "vitest";
import { Pool } from "pg";
import { describePg, PG_URL, pgPool } from "./pg-harness";
import {
  provisionAnchors,
  provisionDrift,
  provisionModes,
  provisionStores,
  provisionVerdicts,
} from "../src/schema";

const NOEXT_URL: string | undefined = process.env.ASGUARD_PG_NOEXT_URL;

if (NOEXT_URL === undefined) {
  // Straight to stdout: vitest's reporter swallows console output on non-TTY runs, and a
  // skip must be loud — never silent.
  process.stdout.write(
    "\n⏭ \"missing pgvector\" case skipped — set ASGUARD_PG_NOEXT_URL to a server WITHOUT the " +
      "vector extension (docker run -d -e POSTGRES_PASSWORD=asguard -p 5434:5432 postgres:17)\n\n",
  );
}

/** The connection string re-pointed at `dbName`, preserving any query string. */
function withDb(url: string, dbName: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${dbName}`;
  return parsed.toString();
}

/**
 * Run `fn` against a brand-new database on the same server as the shared pool. CREATE
 * DATABASE cannot run inside a transaction, so the shared pool's bare `query` is the right
 * tool; `WITH (FORCE)` drops through any lingering backend on the teardown path.
 */
async function withFreshDb(
  dbName: string,
  fn: (pool: Pool) => Promise<void>,
): Promise<void> {
  await pgPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await pgPool.query(`CREATE DATABASE ${dbName}`);
  const pool = new Pool({ connectionString: withDb(PG_URL as string, dbName), statement_timeout: 5000 });
  // The FORCE drop in the finally below terminates this pool's backends server-side
  // (FATAL 57P01 ProcessInterrupts), and pg's end-handshake can still be in flight when
  // it lands — pool.end() does not guarantee the socket is down. That termination noise
  // is expected teardown, not a test failure: swallow it so it can never surface as an
  // unhandled rejection (CI-flake class: one Node version wins the race, another loses).
  pool.on("error", () => {});
  try {
    await fn(pool);
  } finally {
    await pool.end();
    await pgPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
  }
}

/** The verdicts regclass in `pool`'s database, or null when the telemetry DDL never ran. */
async function verdictsTable(pool: Pool): Promise<string | null> {
  const res = await pool.query<{ reg: string | null }>(
    "SELECT to_regclass('asguard_verdicts') AS reg",
  );
  return res.rows[0].reg;
}

describePg("provisioning", () => {
  it("provision is idempotent — twice, both ok", async () => {
    await withFreshDb("asguard_prov_idem", async (pool) => {
      const first = await provisionStores(pool, { telemetry: true });
      expect(first).toEqual({ ok: true });
      const second = await provisionStores(pool, { telemetry: true });
      expect(second).toEqual({ ok: true });
      await expect(pool.query("SELECT 1 FROM asguard_anchors")).resolves.toBeDefined();
      await expect(pool.query("SELECT 1 FROM asguard_agent_modes")).resolves.toBeDefined();
      await expect(pool.query("SELECT 1 FROM asguard_drift")).resolves.toBeDefined();
      await expect(pool.query("SELECT 1 FROM asguard_verdicts")).resolves.toBeDefined();
    });
  });

  it("telemetry: false skips the verdicts DDL — true creates it", async () => {
    await withFreshDb("asguard_prov_tele", async (pool) => {
      const off = await provisionStores(pool, { telemetry: false });
      expect(off).toEqual({ ok: true });
      expect(await verdictsTable(pool)).toBeNull();

      const on = await provisionStores(pool, { telemetry: true });
      expect(on).toEqual({ ok: true });
      expect(await verdictsTable(pool)).toBe("asguard_verdicts");
    });
  });

  it("each per-store provisioner returns ok", async () => {
    await withFreshDb("asguard_prov_each", async (pool) => {
      await expect(provisionAnchors(pool)).resolves.toEqual({ ok: true });
      await expect(provisionModes(pool)).resolves.toEqual({ ok: true });
      await expect(provisionDrift(pool)).resolves.toEqual({ ok: true });
      await expect(provisionVerdicts(pool)).resolves.toEqual({ ok: true });
    });
  });

  // Unset ASGUARD_PG_NOEXT_URL is a genuine SKIP, not a pass: the case must never inflate a
  // green summary — vitest reports it as skipped, and the loud stdout line above still prints.
  (NOEXT_URL === undefined ? it.skip : it)(
    "missing pgvector fails loud but soft — { ok: false, error } naming vector, no throw",
    async () => {
      const noextUrl = NOEXT_URL as string; // the skip guard above guarantees it

      const server = new Pool({ connectionString: noextUrl, statement_timeout: 5000 });
      try {
        await server.query("DROP DATABASE IF EXISTS asguard_noext");
        await server.query("CREATE DATABASE asguard_noext");

        const noext = new Pool({ connectionString: withDb(noextUrl, "asguard_noext"), statement_timeout: 5000 });
        try {
          // The await itself is the "no throw" proof: a rejection would fail this test loudly.
          const result = await provisionStores(noext);
          expect(result.ok).toBe(false);
          if (!result.ok) expect(result.error).toContain("vector");
        } finally {
          await noext.end();
        }
      } finally {
        await server.query("DROP DATABASE IF EXISTS asguard_noext").catch(() => {});
        await server.end();
      }
    },
  );
});
