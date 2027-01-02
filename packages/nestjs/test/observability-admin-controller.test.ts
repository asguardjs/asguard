import "reflect-metadata";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { RequestMethod } from "@nestjs/common";
import { METHOD_METADATA, PATH_METADATA, PIPES_METADATA } from "@nestjs/common/constants";
import { generateSchema, type SchemaObject } from "@nestjs/swagger";
import { Test } from "@nestjs/testing";
import type { LedgerRow, LedgerSummary, VerdictRecord } from "@asguardjs/asguard-storage-pg";
import type { PgDeps } from "@asguardjs/asguard";
// The read fns are mocked, not the pool beneath them (as the anchors suite does): the
// controller's contract with the ledger read is call-and-shape, and vi.mock pins exactly that.
vi.mock("@asguardjs/asguard-storage-pg", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@asguardjs/asguard-storage-pg")>();
  return { ...actual, getVerdict: vi.fn(), ledgerStats: vi.fn(), recentVerdicts: vi.fn() };
});
import { getVerdict, ledgerStats, recentVerdicts } from "@asguardjs/asguard-storage-pg";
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

// A PgDeps the mocked reads never touch — present only so `requirePg` has something to forward;
// the `toHaveBeenCalledWith` pins below assert the controller passes THIS instance.
const PG_DEPS = { pool: {} } as unknown as PgDeps;

function makeCtx(opts: { pg?: PgDeps; schema?: string } = {}) {
  // The controller reads exactly two fields off the context — `pgDeps` and `schema` — so the
  // stub is partial on purpose and the cast says so (`as unknown as`, the intentional form).
  const ctx: AsguardAdminContext = {
    guard: {} as AsguardAdminContext["guard"],
    wiring: {} as unknown as AsguardAdminContext["wiring"],
    stores: {} as AsguardAdminContext["stores"],
    // the provider normalizes the boot's configured schema to storage-pg's default
    schema: opts.schema ?? "asguard",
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

/** One feed row, the seventeen fields `recentVerdicts` promises. */
function ledgerRow(over: Partial<LedgerRow> = {}): LedgerRow {
  return {
    id: 7, // the verdict table's identity PK, already widened from bigint text by the read
    ts: new Date("2026-12-01T00:00:00.000Z"),
    agent: "abigail",
    identityKey: "u1",
    modality: "text",
    confidence: 0.77,
    action: "redirect",
    originalAction: "block", // shadow rewrote it — the effective action still reads redirect
    leg: "drift",
    flagged: false,
    embedBand: null,
    decisionsP: null,
    decisionsBand: null,
    v2P: null, // no v2 twin ran on this row
    v2Band: null,
    latencyMs: 12,
    sessionId: "s-feed",
    ...over,
  };
}

/** One record row, the twenty-one fields `getVerdict` promises. */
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
  it("maps the feed through the explicit twelve-field DTO — never a spread", async () => {
    reads.recentVerdicts.mockResolvedValue([
      ledgerRow(),
      ledgerRow({
        ts: new Date("2026-12-02T00:00:00.000Z"),
        identityKey: "u2",
        originalAction: null,
        sessionId: null, // the row predates the column, or the write carried no session
      }),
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
    expect(first.sessionId).toBe("s-feed"); // the session the console drawer deep-links from
    expect(Object.keys(first).sort()).toEqual(
      ["action", "agent", "decisionsP", "embedBand", "flagged", "id", "identityKey", "latencyMs",
        "leg", "originalAction", "sessionId", "ts"],
    );
    // NULL columns stay null — the feed's key set is fixed at twelve fields, full row or not
    expect(result.verdicts[1].originalAction).toBeNull();
    expect(result.verdicts[1].embedBand).toBeNull();
    expect(result.verdicts[1].decisionsP).toBeNull();
    expect(result.verdicts[1].sessionId).toBeNull();
    expect(Object.keys(result.verdicts[1]).sort()).toEqual(Object.keys(first).sort());
  });

  it("feed projection carries the row id — the handle a verdict deep-link needs, still a number", async () => {
    // storage widens the bigint text itself; the DTO must not drop what it was handed
    reads.recentVerdicts.mockResolvedValue([
      ledgerRow({ id: 41 }),
      ledgerRow({ id: 42, sessionId: null }),
    ]);
    const { ctx } = makeCtx({ pg: PG_DEPS });
    const { controller } = await boot(ctx);

    const result: VerdictsResult = await controller.verdicts();
    expect(result.verdicts[0]?.id).toBe(41);
    expect(typeof result.verdicts[0]?.id).toBe("number"); // a widened number, not the raw text
    expect(result.verdicts[1]?.id).toBe(42); // per row, not just the first
  });

  it("a ?sessionId= query param scopes the feed — forwarded verbatim beside schema/limit", async () => {
    reads.recentVerdicts.mockResolvedValue([]);
    const { ctx } = makeCtx({ pg: PG_DEPS });
    const { controller } = await boot(ctx);

    await controller.verdicts(undefined, "s1");
    expect(reads.recentVerdicts).toHaveBeenCalledWith(PG_DEPS, {
      schema: "asguard",
      sessionId: "s1",
    });
    // the filter composes with the limit rather than displacing it
    await controller.verdicts("5", "s1");
    expect(reads.recentVerdicts).toHaveBeenLastCalledWith(PG_DEPS, {
      limit: 5,
      schema: "asguard",
      sessionId: "s1",
    });
  });

  it("an absent ?sessionId= forwards undefined — the read's own unfiltered feed", async () => {
    reads.recentVerdicts.mockResolvedValue([]);
    const { ctx } = makeCtx({ pg: PG_DEPS });
    const { controller } = await boot(ctx);

    await controller.verdicts();
    await controller.verdicts("2");
    // read the forwarded opts directly: deep equality silently forgives a missing key, so the
    // pin here is key PRESENCE — the param is named at the boundary and forwards undefined.
    const flat = reads.recentVerdicts.mock.calls[0]?.[1] as Record<string, unknown>;
    const limited = reads.recentVerdicts.mock.calls[1]?.[1] as Record<string, unknown>;
    expect(Object.keys(flat)).toContain("sessionId");
    expect(flat.sessionId).toBeUndefined();
    expect(flat.schema).toBe("asguard");
    expect(Object.keys(limited)).toContain("sessionId");
    expect(limited.sessionId).toBeUndefined();
    expect(limited.limit).toBe(2);
  });

  it("forwards THE boot's pgDeps, and no limit when ?limit= is absent", async () => {
    reads.recentVerdicts.mockResolvedValue([]);
    const { ctx } = makeCtx({ pg: PG_DEPS });
    const { controller } = await boot(ctx);

    await controller.verdicts();
    expect(reads.recentVerdicts).toHaveBeenCalledTimes(1);
    expect(reads.recentVerdicts).toHaveBeenCalledWith(PG_DEPS, { schema: "asguard" });
  });

  it("forwards a parsed ?limit= integer", async () => {
    reads.recentVerdicts.mockResolvedValue([]);
    const { ctx } = makeCtx({ pg: PG_DEPS });
    const { controller } = await boot(ctx);

    await controller.verdicts("5");
    expect(reads.recentVerdicts).toHaveBeenCalledWith(PG_DEPS, { limit: 5, schema: "asguard" });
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
  it("maps the record through the explicit sixteen-field DTO — the embedding becomes its presence", async () => {
    reads.getVerdict.mockResolvedValue(verdictRecord());
    const { ctx } = makeCtx({ pg: PG_DEPS });
    const { controller } = await boot(ctx);

    const dto: VerdictRecordDto = await controller.verdict("7");
    // the VECTOR never serializes: a payload bomb on the route an operator opens first —
    // `hasEmbedding` + `embedModel` carry the fact instead
    expect(Object.keys(dto).sort()).toEqual(
      ["action", "agent", "decisionsP", "embedBand", "embedModel", "flagged", "hasEmbedding", "id",
        "identityKey", "lang", "latencyMs", "leg", "messageId", "originalAction", "sessionId", "ts"],
    );
    expect(Object.keys(dto)).not.toContain("embedding");
    expect(JSON.stringify(dto)).not.toContain("Float32Array");
    expect(dto.id).toBe(7);
    expect(dto.hasEmbedding).toBe(true);
    expect(dto.embedModel).toBe("stub-embed@1");
    expect(dto.lang).toBe("en");
    expect(dto.messageId).toBe("m-1");
    expect(dto.sessionId).toBe("s-feed");
    expect(dto.ts).toBe("2026-12-01T00:00:00.000Z");
    // the PARSED integer was passed, not the raw path string
    expect(reads.getVerdict).toHaveBeenCalledWith(PG_DEPS, 7, { schema: "asguard" });
  });

  it("record reply still carries id exactly once — the feed's field, inherited not re-declared", async () => {
    reads.getVerdict.mockResolvedValue(verdictRecord({ id: 7 }));
    const { ctx } = makeCtx({ pg: PG_DEPS });
    const { controller } = await boot(ctx);

    const dto: VerdictRecordDto = await controller.verdict("7");
    expect(Object.keys(dto).filter((k) => k === "id")).toHaveLength(1);
    expect(dto.id).toBe(7);
    // the declaration lives on the row DTO; the record adds only its four extras, so the same
    // id documents identically on both routes (no second @ApiProperty shadowing the first)
    expect(Reflect.hasOwnMetadata("swagger/apiModelProperties", LedgerRowDto.prototype, "id")).toBe(true);
    expect(Reflect.hasOwnMetadata("swagger/apiModelProperties", VerdictRecordDto.prototype, "id")).toBe(false);
  });

  it("reads hasEmbedding true beside a NULL stamp — the pre-plan-9 row's honest state", async () => {
    // a stored vector nobody names: presence true, provenance NULL — both survive, because
    // promote reads the stamp
    reads.getVerdict.mockResolvedValue(
      verdictRecord({ embedding: { vector: new Float32Array([1, 0, 0, 0]) }, embedModel: null }),
    );
    const { ctx } = makeCtx({ pg: PG_DEPS });
    const { controller } = await boot(ctx);

    const dto = await controller.verdict("7");
    expect(dto.hasEmbedding).toBe(true);
    expect(dto.embedModel).toBeNull(); // null, not absent — the fixed key set
  });

  it("reads hasEmbedding false with no stored embedding, and the key set stays sixteen", async () => {
    reads.getVerdict.mockResolvedValue(verdictRecord({
      embedding: undefined, embedModel: null, lang: null, messageId: null, sessionId: null,
    }));
    const { ctx } = makeCtx({ pg: PG_DEPS });
    const { controller } = await boot(ctx);

    const dto = await controller.verdict("7");
    expect(dto.hasEmbedding).toBe(false);
    expect(dto.embedModel).toBeNull();
    expect(dto.lang).toBeNull();
    expect(dto.messageId).toBeNull();
    expect(dto.sessionId).toBeNull(); // null, not absent — the fixed key set
    expect(Object.keys(dto).sort()).toEqual(
      ["action", "agent", "decisionsP", "embedBand", "embedModel", "flagged", "hasEmbedding", "id",
        "identityKey", "lang", "latencyMs", "leg", "messageId", "originalAction", "sessionId", "ts"],
    );
  });

  it("is loud when the id names no row — including a NEGATIVE id (storage's guard is type-only)", async () => {
    // `assertVerdictId` admits negative integers; they simply name no row
    reads.getVerdict.mockResolvedValue(undefined);
    const { ctx } = makeCtx({ pg: PG_DEPS });
    const { controller } = await boot(ctx);

    await expect(controller.verdict("999")).rejects.toThrow(/999/);
    await expect(controller.verdict("-1")).rejects.toThrow(/-1/);
    expect(reads.getVerdict).toHaveBeenCalledWith(PG_DEPS, -1, { schema: "asguard" });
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
      failedOpen: 0,
      byModality: {},
    };
    reads.ledgerStats.mockResolvedValue(stats);
    const { ctx } = makeCtx({ pg: PG_DEPS });
    const { controller } = await boot(ctx);

    const dto: LedgerSummaryDto = await controller.ledger();
    expect(dto).toEqual(stats);
    // failedOpen and byModality ride along: the admin surface is where an operator asks how
    // much protection was actually delivered, so the measurement has to reach the API
    expect(Object.keys(dto).sort()).toEqual([
      "allowed", "ambiguous", "byLeg", "byModality", "deflected", "failedOpen", "total",
    ]);
    expect(dto.byLeg).toEqual({ "embed-text": 60, decisions: 30, drift: 10 });
    expect(reads.ledgerStats).toHaveBeenCalledWith(PG_DEPS, { schema: "asguard" });
  });

  it("is loud on a boot without pgDeps", async () => {
    const { ctx } = makeCtx(); // no pg
    const { controller } = await boot(ctx);
    await expect(controller.ledger()).rejects.toBeInstanceOf(AdminRequiresPgError);
    await expect(controller.ledger()).rejects.toThrow(/ledger.*needs pg storage/);
    expect(reads.ledgerStats).not.toHaveBeenCalled();
  });
});

// ─── schema threading — the reads land in the boot's own schema ────────────────

describe("ObservabilityAdminController — the configured schema rides every read", () => {
  /** A boot whose consumer provisioned under their own schema, the way `schema: "myapp"` does. */
  async function bootedWith(schema: string) {
    reads.recentVerdicts.mockResolvedValue([]);
    reads.getVerdict.mockResolvedValue(verdictRecord());
    reads.ledgerStats.mockResolvedValue({
      total: 1, allowed: 1, deflected: 0, ambiguous: 0, byLeg: {},
      failedOpen: 0,
      byModality: {},
    });
    const { ctx } = makeCtx({ pg: PG_DEPS, schema });
    const { controller } = await boot(ctx);
    return controller;
  }

  it("passes the custom schema to all three reads — a 'myapp' boot reads 'myapp' rows", async () => {
    const controller = await bootedWith("myapp");

    await controller.verdicts("2");
    await controller.verdict("7");
    await controller.ledger();
    expect(reads.recentVerdicts).toHaveBeenCalledWith(PG_DEPS, { limit: 2, schema: "myapp" });
    expect(reads.getVerdict).toHaveBeenCalledWith(PG_DEPS, 7, { schema: "myapp" });
    expect(reads.ledgerStats).toHaveBeenCalledWith(PG_DEPS, { schema: "myapp" });
  });

  it("the default boot names storage-pg's own default schema", async () => {
    const controller = await bootedWith("asguard");
    await controller.verdicts();
    await controller.ledger();
    expect(reads.recentVerdicts).toHaveBeenCalledWith(PG_DEPS, { schema: "asguard" });
    expect(reads.ledgerStats).toHaveBeenCalledWith(PG_DEPS, { schema: "asguard" });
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
    // these routes take no body, so no handler may carry pipe metadata — the host's global pipe is theirs
    for (const method of ["verdicts", "verdict", "ledger"]) {
      expect(Reflect.getMetadata(PIPES_METADATA, proto[method])).toBeUndefined();
    }
  });

  it("Swagger documents the four reply shapes from runtime reflection", () => {
    const row = generateSchema(LedgerRowDto);
    expect(Object.keys(row.schema.properties as Record<string, SchemaObject>).sort()).toEqual(
      ["action", "agent", "decisionsP", "embedBand", "flagged", "id", "identityKey", "latencyMs",
        "leg", "originalAction", "sessionId", "ts"],
    );
    expect(row.schema.required?.sort()).toEqual(
      ["action", "agent", "decisionsP", "embedBand", "flagged", "id", "identityKey", "latencyMs",
        "leg", "originalAction", "sessionId", "ts"],
    );

    const record = generateSchema(VerdictRecordDto);
    expect(Object.keys(record.schema.properties as Record<string, SchemaObject>).sort()).toEqual(
      ["action", "agent", "decisionsP", "embedBand", "embedModel", "flagged", "hasEmbedding", "id",
        "identityKey", "lang", "latencyMs", "leg", "messageId", "originalAction", "sessionId", "ts"],
    );
    expect(Object.keys(record.schema.properties as Record<string, SchemaObject>)).not.toContain("embedding");

    const summary = generateSchema(LedgerSummaryDto);
    // failedOpen and byModality are documented too — an operator reading the Swagger page should
    // see the measurement, not discover it by probing the endpoint
    expect(Object.keys(summary.schema.properties as Record<string, SchemaObject>).sort()).toEqual([
      "allowed", "ambiguous", "byLeg", "byModality", "deflected", "failedOpen", "total",
    ]);

    const feed = generateSchema(VerdictsResult);
    expect(Object.keys(feed.schema.properties as Record<string, SchemaObject>).sort()).toEqual(["verdicts"]);
    expect((feed.schema.properties?.verdicts as SchemaObject).type).toBe("array");
  });

  it("documents sessionId from its @ApiProperty decorator — a bare field vanishes from the doc", () => {
    // The OpenAPI doc is reflected from decorator metadata, so the assertion reads the same key
    // @nestjs/swagger writes: a field added without `@ApiProperty` would be absent here.
    const prop = Reflect.getMetadata(
      "swagger/apiModelProperties",
      LedgerRowDto.prototype,
      "sessionId",
    ) as { type?: unknown; nullable?: boolean; description?: string };
    expect(prop).toBeDefined();
    expect(prop.type).toBe(String);
    expect(prop.nullable).toBe(true); // a sessionless row reads null on the wire
    expect(prop.description).toMatch(/session/i);
    // inherited onto the record route's reply too — the drawer reads the whole record
    expect(
      Reflect.hasMetadata("swagger/apiModelProperties", VerdictRecordDto.prototype, "sessionId"),
    ).toBe(true);
    const wire = generateSchema(LedgerRowDto).schema.properties?.sessionId as SchemaObject;
    expect(wire.type).toBe("string");
    expect(wire.nullable).toBe(true);
  });
});
