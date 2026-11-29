// The createPgStores factory contract. Two suites:
//   · credential validation and boot-safety run WITHOUT a database — they must hold on the
//     plain `npm test` path (no ASGUARD_PG_TEST_URL), since MISSING_CREDENTIALS fires before
//     any connection and a refused connection is exactly the "provisioning failed" case.
//   · everything touching a live server is PG-gated via describePg.
import { describe, expect, it } from "vitest";
import { Pool } from "pg";
import { createPgStores, type PgDeps } from "../src/create-pg-stores";
import { describePg, PG_URL, pgPool } from "./pg-harness";

type ErrorCall = [message: string, meta: Record<string, unknown> | undefined];

function fakeLogger(): { calls: ErrorCall[]; logger: { error(m: string, meta?: Record<string, unknown>): void } } {
  const calls: ErrorCall[] = [];
  return { calls, logger: { error: (message, meta) => void calls.push([message, meta]) } };
}

describe("createPgStores credentials", () => {
  it("throws MISSING_CREDENTIALS when deps is neither { connectionString } nor { pool }", async () => {
    await expect(createPgStores({} as PgDeps)).rejects.toThrowError(
      expect.objectContaining({ name: "AsguardPgError", code: "MISSING_CREDENTIALS" }),
    );
  });

  it("throws MISSING_CREDENTIALS on a blank connectionString — trim-checked, still no pool key", async () => {
    await expect(createPgStores({ connectionString: "   " })).rejects.toThrowError(
      expect.objectContaining({ code: "MISSING_CREDENTIALS" }),
    );
  });

  it("boot never throws when provisioning fails — it resolves and logs", async () => {
    const { calls, logger } = fakeLogger();
    // Nothing listens on this port, so auto-provisioning fails; the factory must still resolve.
    const stores = await createPgStores(
      { connectionString: "postgres://postgres:asguard@127.0.0.1:5999/postgres" },
      { logger },
    );
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toContain("provisioning failed");
    const status = await stores.provision();
    expect(status.ok).toBe(false);
    expect(calls).toHaveLength(1); // still one — provision() reports, it never logs
    await stores.close();
  });
});

describePg("createPgStores", () => {
  it("with a bad connectionString: resolves, logs once, provision() reports ok: false", async () => {
    const { calls, logger } = fakeLogger();
    const stores = await createPgStores(
      { connectionString: "postgres://postgres:asguard@127.0.0.1:5999/postgres" },
      { logger },
    );
    expect(calls).toHaveLength(1); // boot failure only — provision() reports, never logs
    const status = await stores.provision();
    expect(status.ok).toBe(false);
    if (!status.ok) expect(status.error.length).toBeGreaterThan(0);
    expect(calls).toHaveLength(1); // still one — provision() reports, it never logs
    await stores.close();
  });

  it("with a good connectionString: provision() returns ok: true", async () => {
    const stores = await createPgStores({ connectionString: PG_URL as string });
    try {
      await expect(stores.provision()).resolves.toEqual({ ok: true });
      // anchorStore and verdictSink are still memory references interim (Tasks 7-8 swap
      // them); modeStore and driftStore are real pg stores as of Task 6. The bundle shape
      // is complete from Task 4 onward either way.
      expect(stores.anchorStore).toBeDefined();
      expect(stores.modeStore).toBeDefined();
      expect(stores.driftStore).toBeDefined();
      expect(stores.verdictSink).toBeDefined();
    } finally {
      await stores.close();
    }
  });

  it("close() ends the owned pool — provision() afterwards can no longer run", async () => {
    const stores = await createPgStores({ connectionString: PG_URL as string });
    await stores.close();
    const status = await stores.provision();
    expect(status.ok).toBe(false);
  });

  it("close() leaves an injected pool alive", async () => {
    const injected = new Pool({ connectionString: PG_URL as string, statement_timeout: 5000 });
    const stores = await createPgStores({ pool: injected });
    await stores.close();
    await expect(injected.query("SELECT 1")).resolves.toBeDefined();
    await injected.end();
  });

  it("an injected pool alongside a blank connectionString is still valid credentials", async () => {
    const injected = new Pool({ connectionString: PG_URL as string, statement_timeout: 5000 });
    const stores = await createPgStores({ pool: injected, connectionString: "   " });
    try {
      await expect(stores.provision()).resolves.toEqual({ ok: true });
    } finally {
      await stores.close();
      await injected.end();
    }
  });

  it("runRetention is the Task 9 stub — { deleted: 0 }, interface stable now", async () => {
    const stores = await createPgStores({ pool: pgPool });
    await expect(stores.runRetention()).resolves.toEqual({ deleted: 0 });
    await expect(stores.runRetention({ verdictsDays: 30 })).resolves.toEqual({ deleted: 0 });
  });
});
