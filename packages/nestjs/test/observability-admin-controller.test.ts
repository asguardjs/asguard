import "reflect-metadata";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { RequestMethod } from "@nestjs/common";
import { METHOD_METADATA, PATH_METADATA, PIPES_METADATA } from "@nestjs/common/constants";
import { generateSchema, type SchemaObject } from "@nestjs/swagger";
import { Test } from "@nestjs/testing";
import type { LedgerRow, LedgerSummary, VerdictRecord } from "@triptip-org/asguard-storage-pg";
import type { PgDeps } from "@triptip-org/asguard";
// The brief mandates mocking the read fns themselves (not faking the pool beneath them, as
// T10's suite does): the controller's contract with the ledger read is call-and-shape — what
// it passes (THE boot's pgDeps, the parsed limit, the parsed id) and what it replies (the
// explicit DTO pick) — and vi.mock pins exactly that boundary.
vi.mock("@triptip-org/asguard-storage-pg", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@triptip-org/asguard-storage-pg")>();
  return { ...actual, getVerdict: vi.fn(), ledgerStats: vi.fn(), recentVerdicts: vi.fn() };
});
import { getVerdict, ledgerStats, recentVerdicts } from "@triptip-org/asguard-storage-pg";
import {
  AdminRequiresPgError,
  ASGUARD_ADMIN,
  LedgerRowDto,
  LedgerSummaryDto,
  ObservabilityAdminController,
  VerdictRecordDto,
  VerdictsResult,
  type AsguardAdminContext,
} from "../src/index";

const reads = {
  getVerdict: vi.mocked(getVerdict),
  ledgerStats: vi.mocked(ledgerStats),
  recentVerdicts: vi.mocked(recentVerdicts),
};

// ─── the harness ───────────────────────────────────────────────────────────────

/**
 * A PgDeps the mocked reads never touch — present only so `requirePg` has something to
 * forward. The `toHaveBeenCalledWith` pins below assert the controller passes THIS instance
 * (the boot's own handle), not a lookalike.
 */
const PG_DEPS = { pool: {} } as unknown as PgDeps;

function makeCtx(opts: { pg?: PgDeps } = {}) {
  // The observability controller reads exactly one field off the context — `pgDeps` — so the
  // stub is partial on purpose and the cast says so (`as unknown as`, the intentional-
  // conversion form), the same shape T10's harness uses.
  const ctx: AsguardAdminContext = {
    guard: {} as AsguardAdminContext["guard"],
    wiring: {} as unknown as AsguardAdminContext["wiring"],
    stores: {} as AsguardAdminContext["stores"],
    // key-ABSENT when no pg — the same convention the real provider holds
    ...(opts.pg === undefined ? {} : { pgDeps: opts.pg }),
  };
  return { ctx };
}

/** Boots the controller through Nest's own DI, over a stubbed ASGUARD_ADMIN provider. */
async function boot(ctx: AsguardAdminContext) {
  const moduleRef = await Test.createTestingModule({
    controllers: [ObservabilityAdminController],
    providers: [{ provide: ASGUARD_ADMIN, useValue: ctx }],
  }).compile();
  return { moduleRef, controller: moduleRef.get(ObservabilityAdminController) };
}

/** One feed row, the ten fields `recentVerdicts` promises. */
function ledgerRow(over: Partial<LedgerRow> = {}): LedgerRow {
  return {
    ts: new Date("2026-12-01T00:00:00.000Z"),
    agent: "abigail",
    identityKey: "u1",
    action: "redirect",
    originalAction: "block", // shadow rewrote it — the effective action still reads redirect
    leg: "drift",
    flagged: false,
    embedBand: null,
    decisionsP: null,
    latencyMs: 12,
    ...over,
  };
}

/** One record row, the fifteen fields `getVerdict` promises. */
function verdictRecord(over: Partial<VerdictRecord> = {}): VerdictRecord {
  return {
    ...ledgerRow(),
    id: 7,
    embedding: { vector: new Float32Array([1, 0, 0, 0]), modelVersion: "stub-embed@1" },
    embedModel: "stub-embed@1",
    lang: "en",
    messageId: "m-1",
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ─── GET verdicts — the newest-first feed ──────────────────────────────────────

describe("ObservabilityAdminController — GET verdicts", () => {
  it("maps the feed through the explicit ten-field DTO — never a spread", async () => {
    reads.recentVerdicts.mockResolvedValue([
      ledgerRow(),
      ledgerRow({ ts: new Date("2026-12-02T00:00:00.000Z"), identityKey: "u2", originalAction: null }),
    ]);
    const { ctx } = makeCtx({ pg: PG_DEPS });
    const { controller } = await boot(ctx);

    const result: VerdictsResult = await controller.verdicts();
    expect(Object.keys(result)).toEqual(["verdicts"]);
    expect(result.verdicts).toHaveLength(2);
    const first = result.verdicts[0];
    expect(first.ts).toBe("2026-12-01T00:00:00.000Z"); // the Date widened to its ISO string
    expect(first.action).toBe("redirect");
    expect(first.originalAction).toBe("block");
    expect(Object.keys(first).sort()).toEqual(
      ["action", "agent", "decisionsP", "embedBand", "flagged", "identityKey", "latencyMs", "leg", "originalAction", "ts"],
    );
    // NULL columns stay null — the feed's key set is FIXED at ten fields, full row or not
    expect(result.verdicts[1].originalAction).toBeNull();
    expect(result.verdicts[1].embedBand).toBeNull();
    expect(result.verdicts[1].decisionsP).toBeNull();
    expect(Object.keys(result.verdicts[1]).sort()).toEqual(Object.keys(first).sort());
  });

  it("forwards THE boot's pgDeps, and no limit when ?limit= is absent", async () => {
    reads.recentVerdicts.mockResolvedValue([]);
    const { ctx } = makeCtx({ pg: PG_DEPS });
    const { controller } = await boot(ctx);

    await controller.verdicts();
    // the boot's own handle, not a lookalike; the read's own default (10) stays in charge
    expect(reads.recentVerdicts).toHaveBeenCalledTimes(1);
    expect(reads.recentVerdicts).toHaveBeenCalledWith(PG_DEPS, {});
  });

  it("forwards a parsed ?limit= integer", async () => {
    reads.recentVerdicts.mockResolvedValue([]);
    const { ctx } = makeCtx({ pg: PG_DEPS });
    const { controller } = await boot(ctx);

    await controller.verdicts("5");
    expect(reads.recentVerdicts).toHaveBeenCalledWith(PG_DEPS, { limit: 5 });
  });

  it("refuses a limit that cannot be a row count in the caller's process", async () => {
    const { ctx } = makeCtx({ pg: PG_DEPS });
    const { controller } = await boot(ctx);
    await expect(controller.verdicts("abc")).rejects.toThrow(/limit/);
    await expect(controller.verdicts("1.5")).rejects.toThrow(/limit/);
    await expect(controller.verdicts("-2")).rejects.toThrow(/limit/);
    expect(reads.recentVerdicts).not.toHaveBeenCalled();
  });

  it("is loud on a boot without pgDeps — never an empty feed that reads as 'nothing happened'", async () => {
    const { ctx } = makeCtx(); // no pg
    const { controller } = await boot(ctx);
    await expect(controller.verdicts()).rejects.toBeInstanceOf(AdminRequiresPgError);
    await expect(controller.verdicts()).rejects.toThrow(/verdicts.*needs pg storage/);
    expect(reads.recentVerdicts).not.toHaveBeenCalled();
  });
});

// ─── GET verdicts/:id — the whole record ───────────────────────────────────────

describe("ObservabilityAdminController — GET verdicts/:id", () => {
  it("maps the record through the explicit fifteen-field DTO — the embedding becomes its presence", async () => {
    reads.getVerdict.mockResolvedValue(verdictRecord());
    const { ctx } = makeCtx({ pg: PG_DEPS });
    const { controller } = await boot(ctx);

    const dto: VerdictRecordDto = await controller.verdict("7");
    // the VECTOR never serializes: 768 floats of noise to an operator, a payload bomb on the
    // route an operator opens first — `hasEmbedding` + `embedModel` carry the fact instead
    expect(Object.keys(dto).sort()).toEqual(
      ["action", "agent", "decisionsP", "embedBand", "embedModel", "flagged", "hasEmbedding", "id",
        "identityKey", "lang", "latencyMs", "leg", "messageId", "originalAction", "ts"],
    );
    expect(Object.keys(dto)).not.toContain("embedding");
    expect(JSON.stringify(dto)).not.toContain("Float32Array");
    expect(dto.id).toBe(7);
    expect(dto.hasEmbedding).toBe(true);
    expect(dto.embedModel).toBe("stub-embed@1");
    expect(dto.lang).toBe("en");
    expect(dto.messageId).toBe("m-1");
    expect(dto.ts).toBe("2026-12-01T00:00:00.000Z");
    // the controller passed the PARSED integer, not the raw path string
    expect(reads.getVerdict).toHaveBeenCalledWith(PG_DEPS, 7);
  });

  it("reads hasEmbedding true beside a NULL stamp — the pre-plan-9 row's honest state", async () => {
    // a stored vector nobody names: the vector is real data (presence true), the stamp is
    // NULL (provenance unknown) — both facts must survive, because promote reads the stamp
    reads.getVerdict.mockResolvedValue(
      verdictRecord({ embedding: { vector: new Float32Array([1, 0, 0, 0]) }, embedModel: null }),
    );
    const { ctx } = makeCtx({ pg: PG_DEPS });
    const { controller } = await boot(ctx);

    const dto = await controller.verdict("7");
    expect(dto.hasEmbedding).toBe(true);
    expect(dto.embedModel).toBeNull(); // null, not absent — the fixed key set
  });

  it("reads hasEmbedding false with no stored embedding, and the key set stays fifteen", async () => {
    reads.getVerdict.mockResolvedValue(verdictRecord({ embedding: undefined, embedModel: null, lang: null, messageId: null }));
    const { ctx } = makeCtx({ pg: PG_DEPS });
    const { controller } = await boot(ctx);

    const dto = await controller.verdict("7");
    expect(dto.hasEmbedding).toBe(false);
    expect(dto.embedModel).toBeNull();
    expect(dto.lang).toBeNull();
    expect(dto.messageId).toBeNull();
    expect(Object.keys(dto).sort()).toEqual(
      ["action", "agent", "decisionsP", "embedBand", "embedModel", "flagged", "hasEmbedding", "id",
        "identityKey", "lang", "latencyMs", "leg", "messageId", "originalAction", "ts"],
    );
  });

  it("is loud when the id names no row — including a NEGATIVE id (storage's guard is type-only)", async () => {
    // T6's ruling: `assertVerdictId` admits negative integers, and they simply name no row —
    // the route's not-found error is the honest reply, never a silent undefined.
    reads.getVerdict.mockResolvedValue(undefined);
    const { ctx } = makeCtx({ pg: PG_DEPS });
    const { controller } = await boot(ctx);

    await expect(controller.verdict("999")).rejects.toThrow(/999/);
    await expect(controller.verdict("-1")).rejects.toThrow(/-1/);
    expect(reads.getVerdict).toHaveBeenCalledWith(PG_DEPS, -1);
  });

  it("refuses an id that cannot name a row in the caller's process", async () => {
    const { ctx } = makeCtx({ pg: PG_DEPS });
    const { controller } = await boot(ctx);
    await expect(controller.verdict("abc")).rejects.toThrow(/:id/);
    await expect(controller.verdict("1.5")).rejects.toThrow(/:id/);
    expect(reads.getVerdict).not.toHaveBeenCalled();
  });

  it("is loud on a boot without pgDeps", async () => {
    const { ctx } = makeCtx(); // no pg
    const { controller } = await boot(ctx);
    await expect(controller.verdict("7")).rejects.toBeInstanceOf(AdminRequiresPgError);
    await expect(controller.verdict("7")).rejects.toThrow(/verdicts\/:id.*needs pg storage/);
    expect(reads.getVerdict).not.toHaveBeenCalled();
  });
});

// ─── GET ledger — the bucket summary ───────────────────────────────────────────

describe("ObservabilityAdminController — GET ledger", () => {
  it("answers the summary pick — buckets plus the per-leg split", async () => {
    const stats: LedgerSummary = {
      total: 100,
      allowed: 80,
      deflected: 20,
      ambiguous: 7,
      byLeg: { "embed-text": 60, decisions: 30, drift: 10 },
    };
    reads.ledgerStats.mockResolvedValue(stats);
    const { ctx } = makeCtx({ pg: PG_DEPS });
    const { controller } = await boot(ctx);

    const dto: LedgerSummaryDto = await controller.ledger();
    expect(dto).toEqual(stats); // every bucket lands, `byLeg` included
    expect(Object.keys(dto).sort()).toEqual(["allowed", "ambiguous", "byLeg", "deflected", "total"]);
    expect(dto.byLeg).toEqual({ "embed-text": 60, decisions: 30, drift: 10 });
    expect(reads.ledgerStats).toHaveBeenCalledWith(PG_DEPS);
  });

  it("is loud on a boot without pgDeps", async () => {
    const { ctx } = makeCtx(); // no pg
    const { controller } = await boot(ctx);
    await expect(controller.ledger()).rejects.toBeInstanceOf(AdminRequiresPgError);
    await expect(controller.ledger()).rejects.toThrow(/ledger.*needs pg storage/);
    expect(reads.ledgerStats).not.toHaveBeenCalled();
  });
});

// ─── route + swagger metadata ──────────────────────────────────────────────────

describe("ObservabilityAdminController route and swagger metadata", () => {
  const proto = ObservabilityAdminController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const route = (method: string) => ({
    path: Reflect.getMetadata(PATH_METADATA, proto[method]),
    verb: Reflect.getMetadata(METHOD_METADATA, proto[method]),
  });

  it("declares the three read routes under internal/guard/observability", () => {
    expect(Reflect.getMetadata(PATH_METADATA, ObservabilityAdminController)).toBe("internal/guard/observability");
    expect(route("verdicts")).toEqual({ path: "verdicts", verb: RequestMethod.GET });
    expect(route("verdict")).toEqual({ path: "verdicts/:id", verb: RequestMethod.GET });
    expect(route("ledger")).toEqual({ path: "ledger", verb: RequestMethod.GET });
  });

  it("declares the collection BEFORE :id — registration order is match order", () => {
    const order = Object.getOwnPropertyNames(ObservabilityAdminController.prototype);
    expect(order.indexOf("verdicts")).toBeLessThan(order.indexOf("verdict"));
  });

  it("carries no pipe anywhere — every route is a read", () => {
    // The per-route ValidationPipe exists for BODIES; these three routes take none, so not
    // one handler may carry pipe metadata (the global-pipe rule: the host's pipe is theirs).
    for (const method of ["verdicts", "verdict", "ledger"]) {
      expect(Reflect.getMetadata(PIPES_METADATA, proto[method])).toBeUndefined();
    }
  });

  it("Swagger documents the four reply shapes from runtime reflection", () => {
    const row = generateSchema(LedgerRowDto);
    expect(Object.keys(row.schema.properties as Record<string, SchemaObject>).sort()).toEqual(
      ["action", "agent", "decisionsP", "embedBand", "flagged", "identityKey", "latencyMs", "leg", "originalAction", "ts"],
    );
    expect(row.schema.required?.sort()).toEqual(
      ["action", "agent", "decisionsP", "embedBand", "flagged", "identityKey", "latencyMs", "leg", "originalAction", "ts"],
    );

    const record = generateSchema(VerdictRecordDto);
    expect(Object.keys(record.schema.properties as Record<string, SchemaObject>).sort()).toEqual(
      ["action", "agent", "decisionsP", "embedBand", "embedModel", "flagged", "hasEmbedding", "id",
        "identityKey", "lang", "latencyMs", "leg", "messageId", "originalAction", "ts"],
    );
    expect(Object.keys(record.schema.properties as Record<string, SchemaObject>)).not.toContain("embedding");

    const summary = generateSchema(LedgerSummaryDto);
    expect(Object.keys(summary.schema.properties as Record<string, SchemaObject>).sort()).toEqual(
      ["allowed", "ambiguous", "byLeg", "deflected", "total"],
    );

    const feed = generateSchema(VerdictsResult);
    expect(Object.keys(feed.schema.properties as Record<string, SchemaObject>).sort()).toEqual(["verdicts"]);
    expect((feed.schema.properties?.verdicts as SchemaObject).type).toBe("array");
  });
});
