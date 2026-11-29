import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Deliberate deviation from the other packages' verbatim config: this is the one package
    // with a database. Its pg-bearing files share ONE test database (ASGUARD_PG_TEST_URL), and
    // the pg arm's `make` TRUNCATEs asguard_agent_modes/asguard_drift — ACCESS EXCLUSIVE, which
    // would race the real pg stores other files now query through createPgStores. Run files
    // sequentially.
    fileParallelism: false,
  },
});
