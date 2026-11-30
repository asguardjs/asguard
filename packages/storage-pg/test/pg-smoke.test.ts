// Proves the harness, the connection string, and the pgvector image all work together:
// a real connection, the extension present, and a vector literal round-tripping.
import { expect, it } from "vitest";
import { describePg, pgPool } from "./pg-harness";

describePg("pg smoke", () => {
  it("connects — SELECT 1 resolves 1", async () => {
    const res = await pgPool.query("SELECT 1");
    expect(Object.values(res.rows[0])).toEqual([1]);
  });

  it("creates the vector extension — the pgvector image provides it", async () => {
    await expect(pgPool.query("CREATE EXTENSION IF NOT EXISTS vector")).resolves.toBeDefined();
  });

  it("parses a vector literal — SELECT '[1,0]'::vector", async () => {
    const res = await pgPool.query("SELECT '[1,0]'::vector AS v");
    expect(res.rows[0].v).toBe("[1,0]");
  });
});
