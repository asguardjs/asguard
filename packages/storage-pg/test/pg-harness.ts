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
