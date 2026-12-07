import "reflect-metadata";
import { describe, it, expect } from "vitest";
import { RequestMethod } from "@nestjs/common";
import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { generateSchema, type SchemaObject } from "@nestjs/swagger";
import { Test } from "@nestjs/testing";
import { createMemoryStores, type StoresBundle } from "@triptip-org/asguard-core";
import {
  ASGUARD_ADMIN,
  DriftAdminController,
  DriftEntryDto,
  DriftListResult,
  type AsguardAdminContext,
} from "../src/index";

// ─── the harness ───────────────────────────────────────────────────────────────
// Drift is the one admin surface that is memory-store-native: no pgDeps, no embedding, no
// config read — just `stores.driftStore`. So the tests stub the ASGUARD_ADMIN context around
// REAL memory stores from `createMemoryStores` and seed rows through the store's own API
// (`setStreak`/`block`), the way the cascade writes them. Every assertion below is a read of
// a real row, not a mock's memory — and the pgDeps key stays ABSENT, pinning that the surface
// works on a plain memory boot.

/** An hour out — a live window reads blocked:true for the whole test's lifetime. */
const LIVE_UNTIL = Date.now() + 3_600_000;

function makeCtx(): { ctx: AsguardAdminContext; stores: StoresBundle } {
  const stores = createMemoryStores();
  // The drift controller reads exactly one field off the context — `stores` — so the stub is
  // partial on purpose and the cast says so (`as unknown as`, the intentional-conversion
  // form), the same shape T10's harness uses for its narrower context.
  const ctx: AsguardAdminContext = {
    guard: {} as AsguardAdminContext["guard"],
    wiring: {} as unknown as AsguardAdminContext["wiring"],
    stores,
  };
  return { ctx, stores };
}

/** Boots the controller through Nest's own DI, over a stubbed ASGUARD_ADMIN provider. */
async function boot(ctx: AsguardAdminContext) {
  const moduleRef = await Test.createTestingModule({
    controllers: [DriftAdminController],
    providers: [{ provide: ASGUARD_ADMIN, useValue: ctx }],
  }).compile();
  return { moduleRef, controller: moduleRef.get(DriftAdminController) };
}

/** The entries sorted by identityKey — the port promises no order, so pins sort first. */
function sorted(entries: DriftEntryDto[]): DriftEntryDto[] {
  return [...entries].sort((a, b) => (a.identityKey < b.identityKey ? -1 : 1));
}

// ─── GET internal/guard/drift ──────────────────────────────────────────────────

describe("DriftAdminController — GET (the drift ledger, over the real store)", () => {
  it("lists every stored row over real memory stores — streak-only rows included", async () => {
    const { ctx, stores } = makeCtx();
    await stores.driftStore.setStreak("u1", 2);
    await stores.driftStore.setStreak("u2", 0); // an allow reset leaves a streak-0 row behind
    const { controller } = await boot(ctx);

    const result: DriftListResult = await controller.list();

    expect(Object.keys(result)).toEqual(["entries"]);
    expect(sorted(result.entries)).toEqual([
      { identityKey: "u1", streak: 2, blocked: false },
      { identityKey: "u2", streak: 0, blocked: false },
    ]);
    // a streak-only row carries NO blockedUntil — key absent, the port's own absence rule
    expect(Object.keys(result.entries[0]).sort()).toEqual(["blocked", "identityKey", "streak"]);
    expect(Object.keys(result.entries[0])).not.toContain("blockedUntil");
  });

  it("answers an empty store with exactly { entries: [] }", async () => {
    const { ctx } = makeCtx();
    const { controller } = await boot(ctx);
    const result = await controller.list();
    expect(result.entries).toEqual([]);
    expect(Object.keys(result)).toEqual(["entries"]);
  });

  it("reports a live block: blockedUntil as ISO 8601, blocked true", async () => {
    const { ctx, stores } = makeCtx();
    await stores.driftStore.setStreak("u1", 5);
    await stores.driftStore.block("u1", new Date(LIVE_UNTIL));
    const { controller } = await boot(ctx);

    const result = await controller.list();
    const entry = result.entries[0];
    expect(entry.blocked).toBe(true);
    expect(entry.blockedUntil).toBe(new Date(LIVE_UNTIL).toISOString());
    expect(Object.keys(entry).sort()).toEqual(["blocked", "blockedUntil", "identityKey", "streak"]);
    // and the store's own gate agrees — the DTO's flag is the same fact the cascade reads
    expect(await stores.driftStore.isBlocked("u1")).toBe(true);
  });

  it("keeps an expired window visible while blocked reads false — blocking is computed at read time", async () => {
    // The whole point of computing `blocked` here instead of echoing the store's isBlocked:
    // the operator must still SEE the expired row (its blockedUntil, its streak) to know the
    // identity was blocked and can be lifted — expiry must not silently unsee it.
    const { ctx, stores } = makeCtx();
    await stores.driftStore.setStreak("u9", 4);
    await stores.driftStore.block("u9", new Date(Date.now() - 1_000));
    const { controller } = await boot(ctx);

    const result = await controller.list();
    const entry = result.entries[0];
    expect(entry.blocked).toBe(false);
    expect(entry.blockedUntil).not.toBeUndefined();
    expect(Object.keys(entry).sort()).toEqual(["blocked", "blockedUntil", "identityKey", "streak"]);
    expect(await stores.driftStore.isBlocked("u9")).toBe(false);
  });

  it("shows the degenerate window-without-streak row as streak 0, blocked true", async () => {
    // `block` alone can land a window with no streak (the state T4's contract suite pins):
    // the entry must still render — streak 0, never undefined.
    const { ctx, stores } = makeCtx();
    await stores.driftStore.block("w1", new Date(LIVE_UNTIL));
    const { controller } = await boot(ctx);

    const result = await controller.list();
    expect(result.entries).toEqual([
      { identityKey: "w1", streak: 0, blockedUntil: new Date(LIVE_UNTIL).toISOString(), blocked: true },
    ]);
    expect(Object.keys(result.entries[0]).sort()).toEqual(["blocked", "blockedUntil", "identityKey", "streak"]);
  });
});

// ─── DELETE internal/guard/drift/:identityKey ──────────────────────────────────

describe("DriftAdminController — DELETE :identityKey (the reset)", () => {
  it("deletes the identity's WHOLE row — window and streak — and answers exactly { unblocked: true }", async () => {
    const { ctx, stores } = makeCtx();
    await stores.driftStore.setStreak("u1", 5);
    await stores.driftStore.block("u1", new Date(LIVE_UNTIL));
    const { controller } = await boot(ctx);

    const result = await controller.unblock("u1");
    expect(result).toEqual({ unblocked: true });
    expect(Object.keys(result)).toEqual(["unblocked"]);

    // the reset reads as never-blocked, not merely unblocked: the persisted streak is gone
    // with the window, so the next redirect starts the count over (the port's own rule)
    expect(await stores.driftStore.listBlocked()).toEqual([]);
    expect(await stores.driftStore.getStreak("u1")).toBe(0);
    expect(await stores.driftStore.isBlocked("u1")).toBe(false);
  });

  it("throws nothing for an unknown key and touches nothing", async () => {
    const { ctx, stores } = makeCtx();
    await stores.driftStore.setStreak("u1", 3);
    const { controller } = await boot(ctx);

    expect(await controller.unblock("nobody")).toEqual({ unblocked: true });
    expect(sorted(toEntries(await stores.driftStore.listBlocked()))).toEqual([
      { identityKey: "u1", streak: 3, blocked: false },
    ]);
  });
});

/** Lifts raw store rows into DTO-shaped literals so the unknown-key pin can reuse `sorted`. */
function toEntries(rows: Array<{ identityKey: string; streak: number; blockedUntil?: Date }>): DriftEntryDto[] {
  const now = Date.now();
  return rows.map((row) => {
    const entry: DriftEntryDto = {
      identityKey: row.identityKey,
      streak: row.streak,
      blocked: row.blockedUntil !== undefined && row.blockedUntil.getTime() > now,
    };
    if (row.blockedUntil !== undefined) entry.blockedUntil = row.blockedUntil.toISOString();
    return entry;
  });
}

// ─── route + swagger metadata ──────────────────────────────────────────────────

describe("DriftAdminController route and swagger metadata", () => {
  const proto = DriftAdminController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const route = (method: string) => ({
    path: Reflect.getMetadata(PATH_METADATA, proto[method]),
    verb: Reflect.getMetadata(METHOD_METADATA, proto[method]),
  });

  it("declares the two routes under internal/guard/drift", () => {
    expect(Reflect.getMetadata(PATH_METADATA, DriftAdminController)).toBe("internal/guard/drift");
    // `@Get()` with no argument is the collection root — Nest normalizes the empty path to
    // "/" in the metadata, which mounts the same URL as the brief's `GET ""`.
    expect(route("list")).toEqual({ path: "/", verb: RequestMethod.GET });
    expect(route("unblock")).toEqual({ path: ":identityKey", verb: RequestMethod.DELETE });
  });

  it("Swagger documents the entry and the list from runtime reflection", () => {
    const entry = generateSchema(DriftEntryDto);
    expect(Object.keys(entry.schema.properties as Record<string, SchemaObject>).sort()).toEqual(
      ["blocked", "blockedUntil", "identityKey", "streak"],
    );
    // blockedUntil is the one optional field — a row with no window omits it, never nulls it
    expect(entry.schema.required?.sort()).toEqual(["blocked", "identityKey", "streak"]);

    const list = generateSchema(DriftListResult);
    expect(Object.keys(list.schema.properties as Record<string, SchemaObject>).sort()).toEqual(["entries"]);
    expect((list.schema.properties?.entries as SchemaObject).type).toBe("array");
  });
});
