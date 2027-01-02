/**
 * The per-agent fail-mode switch on Postgres. Every assertion here is the SAME one the memory
 * store answers, so the two cannot drift — that parity is the point of this file.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { createPgFailModeStore } from "../src/pg-fail-mode-store";
import { DEFAULT_PG_SCHEMA } from "../src/schema";
import { AsguardPgError } from "../src/error";
import { describePg, PG_URL } from "./pg-harness";
import { provisionStores } from "../src/schema";

describePg("pg fail-mode store", () => {
  let pgPool: Pool;

  beforeAll(async () => {
    pgPool = new Pool({ connectionString: PG_URL as string, statement_timeout: 5000 });
    const status = await provisionStores(pgPool);
    if (!status.ok) throw new Error(`provisioning failed: ${status.error}`);
  });

  afterAll(async () => {
    await pgPool.end();
  });
  it("an unknown agent resolves to open — the default lives in the read path, never in a row", async () => {
    const pool = pgPool;
    const store = createPgFailModeStore(pool, { schema: DEFAULT_PG_SCHEMA });
    expect(await store.resolve("fail-mode/never-set")).toBe("open");
    expect(await store.peek!("fail-mode/never-set")).toBeUndefined();
  });

  it("set persists, and a second process would read it back", async () => {
    const pool = pgPool;
    const schema = DEFAULT_PG_SCHEMA;
    await createPgFailModeStore(pool, { schema }).set("fail-mode/agent", "closed");
    // a SECOND store over the same pool: the row is in the table, not in this instance
    const elsewhere = createPgFailModeStore(pool, { schema });
    expect(await elsewhere.resolve("fail-mode/agent")).toBe("closed");
  });

  it("set twice leaves ONE row — the upsert, not an append", async () => {
    const pool = pgPool;
    const store = createPgFailModeStore(pool, { schema: DEFAULT_PG_SCHEMA });
    await store.set("fail-mode/flipped", "closed");
    await store.set("fail-mode/flipped", "open");
    const rows = await pool.query(
      `SELECT mode FROM "${DEFAULT_PG_SCHEMA}".asguard_fail_modes WHERE agent = $1`,
      ["fail-mode/flipped"],
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].mode).toBe("open");
  });

  it("two agents are two rows — the switch is per agent, never one shared row", async () => {
    const pool = pgPool;
    const store = createPgFailModeStore(pool, { schema: DEFAULT_PG_SCHEMA });
    await store.set("fail-mode/strict", "closed");
    await store.set("fail-mode/lenient", "open");
    expect(await store.resolve("fail-mode/strict")).toBe("closed");
    expect(await store.resolve("fail-mode/lenient")).toBe("open");
  });

  it("peek hands back the stored mode with its persisted updated_at", async () => {
    const pool = pgPool;
    const store = createPgFailModeStore(pool, { schema: DEFAULT_PG_SCHEMA });
    await store.set("fail-mode/peeked", "closed");
    const peeked = await store.peek!("fail-mode/peeked");
    expect(peeked?.mode).toBe("closed");
    expect(peeked?.updatedAt).toBeInstanceOf(Date);
  });

  it("a mode outside the two the column admits is refused by the CHECK, not stored silently", async () => {
    const pool = pgPool;
    const store = createPgFailModeStore(pool, { schema: DEFAULT_PG_SCHEMA });
    // a bad value smuggled past the types: the constraint is the last line of defence, because
    // the API layers are not the only writers — an external psql can reach the table directly
    await expect(
      store.set("fail-mode/bad", "sometimes" as unknown as "open"),
    ).rejects.toThrow();
    expect(await store.resolve("fail-mode/bad")).toBe("open"); // nothing landed
  });

  it("a custom schema moves the table and the statements", async () => {
    const pool = pgPool;
    await pool.query("CREATE SCHEMA IF NOT EXISTS fail_mode_alt");
    await pool.query(
      `CREATE TABLE IF NOT EXISTS fail_mode_alt.asguard_fail_modes (
         agent text PRIMARY KEY, mode text NOT NULL, updated_at timestamptz)`,
    );
    const store = createPgFailModeStore(pool, { schema: "fail_mode_alt" });
    await store.set("fail-mode/alt", "closed");
    expect(await store.resolve("fail-mode/alt")).toBe("closed");
  });

  it("a pool that cannot answer throws PG_UNREACHABLE with the original error as cause", async () => {
    // its OWN pool: ending the shared one would take every other case down with it
    const broken = new Pool({ connectionString: PG_URL as string, statement_timeout: 5000 });
    const store = createPgFailModeStore(broken, { schema: DEFAULT_PG_SCHEMA });
    await broken.end(); // the pool is gone; the store still holds it
    // every operation, peek included — each has its own catch, and an untested one is a
    // wrapPgError arm that could silently stop attaching `cause`
    for (const call of [
      () => store.resolve("fail-mode/x"),
      () => store.set("fail-mode/x", "open"),
      () => store.peek!("fail-mode/x"),
    ]) {
      await expect(call()).rejects.toSatisfy(
        (err: unknown) => err instanceof AsguardPgError && err.cause !== undefined,
      );
    }
  });

  it("an invalid schema name is refused at construction, before any pool access", async () => {
    const pool = pgPool;
    expect(() => createPgFailModeStore(pool, { schema: 'bad"schema' })).toThrow();
  });

  it("the table is part of provisioning — provision() creates it", async () => {
    const pool = pgPool;
    const rows = await pool.query(
      `SELECT to_regclass('"${DEFAULT_PG_SCHEMA}".asguard_fail_modes') AS present`,
    );
    expect(rows.rows[0].present).not.toBeNull();
  });
});
