// Shared harness for every pg-backed test in this package. Import `describePg`/`pgPool`
// instead of wiring your own Pool: one shared pool per describe invocation, created in
// beforeAll and ended in afterAll.
//
// Without ASGUARD_PG_TEST_URL the suite prints a loud skip line (with the exact docker
// one-liner to start pgvector) and skips — never fails, never silently passes. The pool
// is only constructed inside beforeAll, so the skip path never touches a database.
import { afterAll, beforeAll, describe } from "vitest";
import { Pool } from "pg";

/** Postgres connection string for the test database, read at module load. */
export const PG_URL: string | undefined = process.env.ASGUARD_PG_TEST_URL;

/** Pool shared by every test under a describePg invocation. Assigned in beforeAll. */
export let pgPool: Pool;

const SKIP_MESSAGE =
  "⏭ asguard-pg integration tests skipped — set ASGUARD_PG_TEST_URL (docker run -d -e POSTGRES_PASSWORD=asguard -p 5432:5432 pgvector/pgvector:pg16)";

/** Describe a pg-backed suite, skipping loudly when no test database is configured. */
export function describePg(name: string, fn: () => void): void {
  if (PG_URL === undefined) {
    // Written straight to stdout rather than console.log: vitest's reporter swallows
    // console output on non-TTY runs (i.e. every `npm test` in CI), and the skip must
    // be loud — never silent.
    process.stdout.write(`\n${SKIP_MESSAGE}\n\n`);
    describe.skip(name, fn);
    return;
  }

  describe(name, () => {
    beforeAll(() => {
      pgPool = new Pool({ connectionString: PG_URL, statement_timeout: 5000 });
    });

    afterAll(async () => {
      await pgPool.end();
    });

    fn();
  });
}

/** The connection string re-pointed at `dbName`, preserving any query string. */
export function withDb(url: string, dbName: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${dbName}`;
  return parsed.toString();
}

/**
 * Run `fn` against a brand-new database on the same server as the shared pool. CREATE
 * DATABASE cannot run inside a transaction, so the shared pool's bare `query` is the right
 * tool; `WITH (FORCE)` drops through any lingering backend on the teardown path.
 *
 * Live here rather than in one suite because two suites need it (provisioning and the
 * schema cases): both assert DDL semantics that deserve a clean slate, and a throwaway
 * database is what keeps a shared database's existing tables out of the assertion.
 */
export async function withFreshDb(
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
