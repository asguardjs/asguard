// The createPgStores factory contract. Two suites:
//   · credential validation and boot-safety run WITHOUT a database — they must hold on the
//     plain `npm test` path (no ASGUARD_PG_TEST_URL), since MISSING_CREDENTIALS fires before
//     any connection and a refused connection is exactly the "provisioning failed" case.
//   · everything touching a live server is PG-gated via describePg.
import { describe, expect, it } from "vitest";
import { Pool } from "pg";
import { createPgStores, type PgDeps } from "../src/create-pg-stores";
import { createPgVerdictSink, type PgSinkInput } from "../src/pg-verdict-sink";
import { describePg, PG_URL, pgPool } from "./pg-harness";

type ErrorCall = [message: string, meta: Record<string, unknown> | undefined];

function fakeLogger(): { calls: ErrorCall[]; logger: { error(m: string, meta?: Record<string, unknown>): void } } {
  const calls: ErrorCall[] = [];
  return { calls, logger: { error: (message, meta) => void calls.push([message, meta]) } };
}

/** A minimal verdict: only core's required `Verdict` fields plus the port's two identity keys. */
function minimalVerdict(overrides: Partial<PgSinkInput> = {}): PgSinkInput {
  return {
    action: "allow",
    confidence: 0.77,
    leg: "embed-text",
    modality: "text",
    latencyMs: 12,
    flagged: false,
    agent: "factory-retention/agent",
    identityKey: "factory-retention/identity",
    ...overrides,
  };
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

// The telemetry opt-out's boot line. Database-free on purpose — the line is construction
// behavior, so it must hold on the plain `npm test` path, and the black-hole endpoint is
// there to prove the line is ONE line that coexists with a provisioning failure rather than
// replacing it.
describe("createPgStores telemetry boot line", () => {
  const BLACK_HOLE = "postgres://postgres:asguard@127.0.0.1:5999/postgres";

  it("telemetry: false logs exactly once — verdicts not stored, calibration data will not accumulate", async () => {
    const { calls, logger } = fakeLogger();
    const stores = await createPgStores(
      { connectionString: BLACK_HOLE },
      { telemetry: false, logger },
    );
    const telemetryLines = calls.filter(([message]) => message.includes("telemetry disabled"));
    expect(telemetryLines).toHaveLength(1);
    expect(telemetryLines[0][0]).toContain("calibration data will not accumulate");
    // the opt-out line and the provisioning failure are two distinct lines — one config, one fault
    expect(calls.some(([message]) => message.includes("provisioning failed"))).toBe(true);

    // re-provisioning and re-reading the bundle never repeat it: the line is boot-only
    await stores.provision();
    expect(calls.filter(([message]) => message.includes("telemetry disabled"))).toHaveLength(1);
    await stores.close();
  });

  it("telemetry on (the default) never logs the opt-out line", async () => {
    const { calls, logger } = fakeLogger();
    const stores = await createPgStores({ connectionString: BLACK_HOLE }, { logger });
    expect(calls.some(([message]) => message.includes("telemetry disabled"))).toBe(false);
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
      // The bundle is fully pg — all five slots are real Postgres stores (the anchor store
      // and verdict sink included, as of Tasks 7-8). These five assertions are shape pins
      // only: they guard the bundle's field names, not its storage, which every per-store
      // suite covers.
      expect(stores.anchorStore).toBeDefined();
      expect(stores.modeStore).toBeDefined();
      expect(stores.driftStore).toBeDefined();
      expect(stores.verdictSink).toBeDefined();
      expect(stores.thresholdStore).toBeDefined();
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

  it("runRetention delegates to the real job — default window deletes the backdated row only", async () => {
    // The ledger's contents are THIS case's fixture, not whatever the shared database happens
    // to hold: TRUNCATE first, so the factory's DELETE can only ever touch rows written here.
    // The Task 4 stub pin this replaces asserted { deleted: 0 } on an uncontrolled table —
    // vacuous against the stub, and a destructive no-op lottery once the real job landed.
    await pgPool.query("TRUNCATE \"asguard\".asguard_verdicts");
    const sink = createPgVerdictSink(pgPool);
    await sink.write(minimalVerdict({ agent: "factory-retention/fresh" }));
    await sink.write(minimalVerdict({ agent: "factory-retention/backdated" }));
    await pgPool.query(
      "UPDATE \"asguard\".asguard_verdicts SET ts = now() - interval '31 days' WHERE agent = $1",
      ["factory-retention/backdated"],
    );

    const stores = await createPgStores({ pool: pgPool });
    try {
      // No args → the default 30-day window. The stub returned { deleted: 0 } unconditionally,
      // so exactly 1 is the delegation pin: only the real job on the real window produces it.
      await expect(stores.runRetention()).resolves.toEqual({ deleted: 1 });
    } finally {
      await stores.close(); // injected pool — stays open for the other cases
    }

    const survivors = await pgPool.query<{ agent: string }>(
      "SELECT agent FROM \"asguard\".asguard_verdicts ORDER BY agent",
    );
    expect(survivors.rows.map((row) => row.agent)).toEqual(["factory-retention/fresh"]);
  });
});
