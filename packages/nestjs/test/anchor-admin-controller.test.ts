import "reflect-metadata";
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  BadRequestException,
  RequestMethod,
  ValidationPipe,
  type ArgumentMetadata,
  type Type,
} from "@nestjs/common";
import { METHOD_METADATA, PATH_METADATA, PIPES_METADATA } from "@nestjs/common/constants";
import { generateSchema, type SchemaObject } from "@nestjs/swagger";
import { Test } from "@nestjs/testing";
import { createMemoryStores, type AnchorRow, type StoresBundle } from "@triptip-org/asguard-core";
import type { PgDeps } from "@triptip-org/asguard";
import {
  AdminRequiresPgError,
  AnchorListResult,
  AnchorRowDto,
  ASGUARD_ADMIN,
  AnchorAdminController,
  CreateAnchorBody,
  PromoteBody,
  PromotePreview,
  PromoteResult,
  SuspectsResult,
  type AsguardAdminContext,
} from "../src/index";

// ─── the harness ───────────────────────────────────────────────────────────────
// The controller reads ONE thing: the ASGUARD_ADMIN context. So the tests stub that context —
// with REAL in-memory stores from `createMemoryStores` (every store assertion below is a real
// read of a real row, not a mock's memory), a stub embedding port with deterministic unit
// vectors (first-seen text → basis vector 0, next new text → 1, …), and a fake PgDeps whose
// `pool.query` answers the two ledger reads with rows shaped exactly as node-postgres hands
// them back (snake_case columns, bigint id as TEXT, the embedding as its pgvector text
// literal). The REAL `getVerdict`/`corpusModelVersions` from storage-pg run over that fake
// pool — the gate logic is exercised through its actual mapping, not through a mocked module.

const CORPUS_VERSION = "corp-1";
const STUB_MODEL = "stub-embed@1";
/** cluster → family, the stub `wiring.familyOf` answers from this map (unknown → "out"). */
const FAMILIES: Record<string, "in" | "out"> = { "demo:in": "in", "demo:out": "out" };

/** The nth unit basis vector — two distinct texts are orthogonal, so cosine is 0 or 1. */
function unit(index: number): Float32Array {
  const vector = new Float32Array(4);
  vector[index] = 1;
  return vector;
}

/** Deterministic embedding port: text → its vector, and every call is recorded. */
function stubEmbedding() {
  const modelVersion = STUB_MODEL;
  const calls: string[] = [];
  const assigned = new Map<string, number>();
  const embed = vi.fn(async (text: string) => {
    let index = assigned.get(text);
    if (index === undefined) {
      index = assigned.size;
      assigned.set(text, index);
    }
    calls.push(text);
    return { vector: unit(index), modelVersion };
  });
  return { port: { embed }, calls };
}

/**
 * A verdict row as node-postgres returns it: snake_case columns, the bigint id as TEXT, the
 * `vector` column as its pgvector text literal. The real `getVerdict` maps this — nothing here
 * pre-empts that mapping, so a shape drift in storage-pg would fail these tests, which is the
 * point of faking at the pool boundary.
 */
function verdictRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "7",
    ts: new Date("2026-12-01T00:00:00.000Z"),
    agent: "abigail",
    identity_key: "u1",
    action: "redirect",
    original_action: null,
    leg: "embed-text",
    flagged: true,
    embed_band: "block",
    decisions_p: null,
    latency_ms: 12,
    embedding: "[1,0,0,0]",
    embed_model: STUB_MODEL,
    lang: "en",
    message_id: "m-1",
    ...over,
  };
}

/**
 * The fake pool: `getVerdict` asks `asguard_verdicts`, `corpusModelVersions` asks
 * `asguard_anchors`. Each test states what those two reads find; every query is recorded so a
 * test can pin that the controller passed the PARSED integer id through, not the raw string.
 */
function fakePg(opts: { verdict?: Record<string, unknown>; corpus?: Array<{ model_version: string }> } = {}) {
  const query = vi.fn(async (sql: string) =>
    sql.includes("asguard_anchors")
      ? { rows: opts.corpus ?? [] }
      : { rows: opts.verdict === undefined ? [] : [opts.verdict] },
  );
  return { deps: { pool: { query } } as unknown as PgDeps, query };
}

function makeCtx(
  opts: {
    pg?: PgDeps;
    /** A store without `nearest`, for the "cannot search" arms — a partial `AnchorStore`. */
    anchorStore?: StoresBundle["anchorStore"];
  } = {},
) {
  const stores: StoresBundle = {
    ...createMemoryStores(),
    ...(opts.anchorStore === undefined ? {} : { anchorStore: opts.anchorStore }),
  };
  const embed = stubEmbedding();
  // The controller reads exactly three fields off the wiring; the rest of `AsguardWiring`
  // (the armed guard, the config, the sink) is not this surface's business, so the stub is
  // partial on purpose and the cast says so — `as unknown as`, the intentional-conversion
  // form, rather than a structural lie that would break the moment the interface grows.
  const ctx: AsguardAdminContext = {
    guard: {} as AsguardAdminContext["guard"],
    wiring: {
      embedding: embed.port,
      familyOf: (cluster: string) => FAMILIES[cluster] ?? "out",
      corpusVersion: CORPUS_VERSION,
    } as unknown as AsguardAdminContext["wiring"],
    stores,
    // key-ABSENT when no pg — the same convention the real provider holds, so
    // `"pgDeps" in ctx` and `pgDeps === undefined` agree in tests too
    ...(opts.pg === undefined ? {} : { pgDeps: opts.pg }),
  };
  return { ctx, stores, embed };
}

/** Boots the controller through Nest's own DI, over a stubbed ASGUARD_ADMIN provider. */
async function boot(ctx: AsguardAdminContext) {
  const moduleRef = await Test.createTestingModule({
    controllers: [AnchorAdminController],
    providers: [{ provide: ASGUARD_ADMIN, useValue: ctx }],
  }).compile();
  return { moduleRef, controller: moduleRef.get(AnchorAdminController) };
}

/** Seeds one row straight into the store, the way a pack install or an earlier promote would. */
async function seed(store: StoresBundle["anchorStore"], over: Partial<AnchorRow> & { cluster: string; utterance: string }): Promise<AnchorRow> {
  return store.upsert({
    vector: unit(0),
    corpusVersion: CORPUS_VERSION,
    modelVersion: STUB_MODEL,
    modality: "text",
    ...over,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ─── CRUD ──────────────────────────────────────────────────────────────────────

describe("AnchorAdminController — CRUD over the real store", () => {
  it("GET lists the corpus by explicit pick — seven fields, never the vector", async () => {
    const { ctx } = makeCtx();
    await seed(ctx.stores.anchorStore, { cluster: "demo:in", utterance: "book a trip" });
    const { controller } = await boot(ctx);

    const result = await controller.list();
    expect(Object.keys(result)).toEqual(["anchors"]);
    expect(result.anchors).toHaveLength(1);
    expect(result.anchors[0]).toEqual({
      id: expect.any(String),
      cluster: "demo:in",
      utterance: "book a trip",
      corpusVersion: CORPUS_VERSION,
      modelVersion: STUB_MODEL,
      modality: "text",
    });
    expect(Object.keys(result.anchors[0]).sort()).toEqual(
      ["cluster", "corpusVersion", "id", "modality", "modelVersion", "utterance"],
    );
    // the vector never rides a response — it is the store's internal, and echoing it would
    // hand every caller a float array they cannot use
    expect(Object.keys(result.anchors[0])).not.toContain("vector");
  });

  it("GET ?modality= filters through the store's load", async () => {
    const { ctx } = makeCtx();
    await seed(ctx.stores.anchorStore, { cluster: "demo:in", utterance: "book a trip" });
    await seed(ctx.stores.anchorStore, {
      cluster: "demo:out",
      utterance: "a picture",
      modality: "image",
    });
    const { controller } = await boot(ctx);

    // text is the default corpus view — the image row is a future modality, not today's
    expect((await controller.list()).anchors.map((a) => a.cluster)).toEqual(["demo:in"]);
    expect((await controller.list("image")).anchors.map((a) => a.cluster)).toEqual(["demo:out"]);
  });

  it("GET rejects a modality outside the five the port knows", async () => {
    const { ctx } = makeCtx();
    const { controller } = await boot(ctx);
    await expect(controller.list("video-not-a-modality")).rejects.toThrow(/modality/);
  });

  it("POST embeds fresh text and stamps the wiring's corpusVersion — no packId unless asked", async () => {
    const { ctx, embed } = makeCtx();
    const { controller } = await boot(ctx);

    const created = await controller.create({ utterance: "cancel my hotel", cluster: "demo:out", family: "out" });

    expect(embed.port.embed).toHaveBeenCalledWith("cancel my hotel", { modality: "text" });
    expect(embed.calls).toEqual(["cancel my hotel"]);
    expect(created.id).toEqual(expect.any(String));
    expect(created.cluster).toBe("demo:out");
    expect(created.utterance).toBe("cancel my hotel");
    expect(created.corpusVersion).toBe(CORPUS_VERSION);
    expect(created.modelVersion).toBe(STUB_MODEL);
    expect(created.modality).toBe("text");
    expect(Object.keys(created).sort()).toEqual(
      ["cluster", "corpusVersion", "id", "modality", "modelVersion", "utterance"],
    );
    // the row landed in the REAL store, and it landed pack-less: no provenance key at all
    const stored = await ctx.stores.anchorStore.load("text");
    expect(stored).toHaveLength(1);
    expect("packId" in stored[0]).toBe(false);
    expect("packVersion" in stored[0]).toBe(false);
  });

  it("POST carries pack provenance ONLY when the caller passes it — and that row is sweepable", async () => {
    const { ctx } = makeCtx();
    const { controller } = await boot(ctx);

    const packed = await controller.create({
      utterance: "cancel my hotel",
      cluster: "demo:out",
      family: "out",
      packId: "travel-pack",
      packVersion: "2",
    });
    expect(packed.packId).toBe("travel-pack");
    expect(packed.packVersion).toBe("2");
    expect(Object.keys(packed).sort()).toEqual(
      ["cluster", "corpusVersion", "id", "modality", "modelVersion", "packId", "packVersion", "utterance"],
    );

    await ctx.stores.anchorStore.removeByPack("travel-pack");
    expect(await ctx.stores.anchorStore.load("text")).toHaveLength(0);
  });

  it("POST discloses effectiveFamily when the cluster is NEW — the wiring scores it 'out' whatever was declared", async () => {
    const { ctx } = makeCtx();
    const { controller } = await boot(ctx);

    // "travel:in" is unknown to the wiring's cluster→family map: familyOf answers "out" for
    // it no matter what the caller declared, so the reply must SAY so rather than leave the
    // operator believing the row scores in-family.
    const created = await controller.create({
      utterance: "cancel my hotel",
      cluster: "travel:in",
      family: "in",
    });

    expect(created.effectiveFamily).toBe("out");
    // the disclosure rides beside the row's own fields — and the agreeing case's key set is
    // still pinned byte-for-byte by the test above
    expect(Object.keys(created).sort()).toEqual(
      ["cluster", "corpusVersion", "effectiveFamily", "id", "modality", "modelVersion", "utterance"],
    );
  });

  it("FIREWALL: a created row survives removeByPack for any pack", async () => {
    const { ctx } = makeCtx();
    const { controller } = await boot(ctx);
    const created = await controller.create({ utterance: "cancel my hotel", cluster: "demo:out", family: "out" });

    await ctx.stores.anchorStore.removeByPack("any_pack");
    await ctx.stores.anchorStore.removeByPack("travel-pack", { keepVersion: "9" });

    const after = await ctx.stores.anchorStore.load("text");
    expect(after.map((row) => row.id)).toEqual([created.id]);
  });

  it("DELETE :id removes the row and answers exactly { removed: true }", async () => {
    const { ctx } = makeCtx();
    const row = await seed(ctx.stores.anchorStore, { cluster: "demo:in", utterance: "book a trip" });
    const { controller } = await boot(ctx);

    expect(await controller.remove(row.id)).toEqual({ removed: true });
    expect(Object.keys(await controller.remove(row.id))).toEqual(["removed"]);
    expect(await ctx.stores.anchorStore.load("text")).toHaveLength(0);
  });

  it("DELETE pack/:packId sweeps that pack's other versions and answers exactly { swept: true }", async () => {
    const { ctx } = makeCtx();
    await seed(ctx.stores.anchorStore, { cluster: "demo:in", utterance: "v1", packId: "travel-pack", packVersion: "1" });
    await seed(ctx.stores.anchorStore, { cluster: "demo:in", utterance: "v2", packId: "travel-pack", packVersion: "2" });
    await seed(ctx.stores.anchorStore, { cluster: "demo:out", utterance: "mine" });
    const { controller } = await boot(ctx);

    const result = await controller.sweepPack("travel-pack", "2");
    expect(result).toEqual({ swept: true });
    expect(Object.keys(result)).toEqual(["swept"]);

    const survivors = await ctx.stores.anchorStore.load("text");
    // the kept version survives, the pack's other version goes, the pack-less row is untouched
    expect(survivors.map((row) => row.utterance).sort()).toEqual(["mine", "v2"]);
  });
});

// ─── the suspect search ────────────────────────────────────────────────────────

describe("GET near — suspects for one verdict's embedding", () => {
  /** Boots with the three-row corpus seeded and a verdict whose embedding IS basis vector 0. */
  async function seededNear(opts: { verdict?: Record<string, unknown>; corpus?: Array<{ model_version: string }> } = {}) {
    const pg = fakePg({ verdict: verdictRow(), ...opts });
    const { ctx } = makeCtx({ pg: pg.deps });
    await seed(ctx.stores.anchorStore, { cluster: "demo:in", utterance: "book a trip", vector: unit(0) });
    await seed(ctx.stores.anchorStore, { cluster: "demo:out", utterance: "write a poem", vector: unit(1) });
    await seed(ctx.stores.anchorStore, { cluster: "demo:out", utterance: "tell a joke", vector: unit(2) });
    const { controller } = await boot(ctx);
    return { controller, pg };
  }

  it("ranks the corpus by true cosine, truncates to ?limit=, and carries similarity", async () => {
    const { controller, pg } = await seededNear();

    const result = await controller.near({ verdictId: "7", limit: "2" });

    expect(Object.keys(result).sort()).toEqual(["anchors", "verdictId"]);
    expect(result.verdictId).toBe(7);
    expect(result.anchors).toHaveLength(2);
    // the verdict's embedding IS basis vector 0: a perfect hit first, orthogonal rows after
    expect(result.anchors[0].utterance).toBe("book a trip");
    expect(result.anchors[0].similarity).toBeCloseTo(1, 5);
    expect(result.anchors[1].similarity).toBe(0);
    // every suspect is the row DTO plus similarity — and the vector still never leaks
    expect(Object.keys(result.anchors[0]).sort()).toEqual(
      ["cluster", "corpusVersion", "id", "modality", "modelVersion", "similarity", "utterance"],
    );
    // the controller passed the PARSED integer, not the raw query string
    expect(pg.query).toHaveBeenCalledWith(expect.stringContaining("asguard_verdicts"), [7]);
  });

  it("defaults the limit to the port's own five when ?limit= is absent", async () => {
    const { controller } = await seededNear();
    const result = await controller.near({ verdictId: "7" });
    expect(result.anchors).toHaveLength(3); // the corpus is smaller than the default limit
  });

  it("refuses a non-integer ?limit= and a missing ?verdictId= in the caller's process", async () => {
    const { controller } = await seededNear();
    await expect(controller.near({ verdictId: "7", limit: "1.5" })).rejects.toThrow(/limit/);
    await expect(controller.near({ verdictId: "7", limit: "-2" })).rejects.toThrow(/limit/);
    await expect(controller.near({})).rejects.toThrow(/verdictId/);
    await expect(controller.near({ verdictId: "abc" })).rejects.toThrow(/verdictId/);
  });

  it("is loud on a boot without pgDeps — never an empty list that reads as 'no suspects'", async () => {
    const { ctx } = makeCtx(); // no pg
    const { controller } = await boot(ctx);
    await expect(controller.near({ verdictId: "7" })).rejects.toBeInstanceOf(AdminRequiresPgError);
    await expect(controller.near({ verdictId: "7" })).rejects.toThrow(/near.*needs pg storage/);
  });

  it("is loud when the id names no row", async () => {
    const { controller } = await seededNear({ verdict: undefined }); // no such ledger row
    await expect(controller.near({ verdictId: "999" })).rejects.toThrow(/999/);
  });

  it("is loud when the verdict carries no stored embedding — there is nothing to search with", async () => {
    const { controller } = await seededNear({ verdict: verdictRow({ embedding: null, embed_model: null }) });
    await expect(controller.near({ verdictId: "7" })).rejects.toThrow(/7.*embedding/);
  });

  it("is loud when the store implements no nearest — an empty reply would read as 'no suspects'", async () => {
    // The preview treats a searchless store as "nothing to suggest"; `near` CANNOT, because
    // silence here is a storage answer to a route whose only job is the search.
    const memory = createMemoryStores();
    const pg = fakePg({ verdict: verdictRow() });
    const { ctx } = makeCtx({
      pg: pg.deps,
      anchorStore: {
        load: (m) => memory.anchorStore.load(m),
        upsert: (row) => memory.anchorStore.upsert(row),
        remove: (id) => memory.anchorStore.remove(id),
        removeByPack: (id, o) => memory.anchorStore.removeByPack(id, o),
      },
    });
    const { controller } = await boot(ctx);
    await expect(controller.near({ verdictId: "7" })).rejects.toThrow(/nearest/);
  });
});

// ─── the promote loop ──────────────────────────────────────────────────────────

describe("POST promote — the verdict→anchor loop", () => {
  /** Boots with a pg fake whose verdict/corpus reads are the test's to script. */
  async function promoteOver(opts: { verdict?: Record<string, unknown>; corpus?: Array<{ model_version: string }> } = {}) {
    const pg = fakePg(opts);
    const { ctx, embed } = makeCtx({ pg: pg.deps });
    const { controller } = await boot(ctx);
    return { controller, pg, embed, ctx };
  }

  /** Typed as the body it travels as, so `family: "out"` stays the literal the pipe allows. */
  const BODY: PromoteBody = { utterance: "cancel my hotel", cluster: "demo:out", family: "out", verdictId: 7 };

  it("reuses the verdict's stored vector when the corpus is single-stamped with the verdict's encoder", async () => {
    const { controller, ctx, embed } = await promoteOver({
      verdict: verdictRow(),
      corpus: [{ model_version: STUB_MODEL }],
    });

    const result: PromoteResult = await controller.promote({ ...BODY });

    expect(result.source).toBe("verdict-vector");
    // the embedding port was NOT called — no money spent, and no second vector minted
    expect(embed.calls).toEqual([]);
    // the reply carries the verdict's stamp over the wiring's corpusVersion
    expect(result.corpusVersion).toBe(CORPUS_VERSION);
    expect(result.modelVersion).toBe(STUB_MODEL);
    // and the STORED row carries the verdict's own vector — [1,0,0,0], verbatim, not a
    // re-embed of the utterance (which would also be basis vector 0, so the reply's `source`
    // is the assertion that actually distinguishes the two paths)
    const stored = await ctx.stores.anchorStore.load("text");
    expect(stored).toHaveLength(1);
    expect(Array.from(stored[0].vector)).toEqual([1, 0, 0, 0]);
  });

  it("reuses onto an EMPTY corpus too — nothing to mismatch is the gate's permissive half", async () => {
    const { controller, embed } = await promoteOver({ verdict: verdictRow(), corpus: [] });
    const result = await controller.promote({ ...BODY });
    expect(result.source).toBe("verdict-vector");
    expect(embed.calls).toEqual([]);
  });

  it("re-embeds when the corpus is stamped by another encoder", async () => {
    const { controller, embed } = await promoteOver({
      verdict: verdictRow(),
      corpus: [{ model_version: "other-embed@2" }],
    });
    const result = await controller.promote({ ...BODY });
    expect(result.source).toBe("fresh-embed");
    expect(embed.calls).toEqual(["cancel my hotel"]);
    expect(result.modelVersion).toBe(STUB_MODEL); // the fresh embed's stamp, not the verdict's
  });

  it("re-embeds when the corpus carries two distinct stamps — a mixed space scores nothing", async () => {
    const { controller, embed } = await promoteOver({
      verdict: verdictRow(),
      corpus: [{ model_version: STUB_MODEL }, { model_version: "other-embed@2" }],
    });
    const result = await controller.promote({ ...BODY });
    expect(result.source).toBe("fresh-embed");
    expect(embed.calls).toEqual(["cancel my hotel"]);
  });

  it("re-embeds when embed_model is NULL — provenance unknown refuses reuse even with a vector", async () => {
    // the pre-plan-9 row: a real stored vector beside a NULL stamp. The vector is real data,
    // but nothing names its encoder, so the gate refuses — `embedModel` is THE authority.
    const { controller, embed } = await promoteOver({
      verdict: verdictRow({ embed_model: null }),
      corpus: [{ model_version: STUB_MODEL }],
    });
    const result = await controller.promote({ ...BODY });
    expect(result.source).toBe("fresh-embed");
    expect(embed.calls).toEqual(["cancel my hotel"]);
  });

  it("refuses a NULL stamp onto an EMPTY corpus too — the fail-safe is its own branch", async () => {
    // This is the case ONLY the `stamp === null` guard answers: an empty corpus passes the
    // gate's permissive half outright, and nothing else in the comparison (`corpus[0] ===
    // stamp`) can reject a NULL — so a NULL-stamp vector beside an empty corpus must still
    // never be reused, because nothing names what produced it.
    const { controller, embed } = await promoteOver({
      verdict: verdictRow({ embed_model: null }),
      corpus: [],
    });
    const result = await controller.promote({ ...BODY });
    expect(result.source).toBe("fresh-embed");
    expect(embed.calls).toEqual(["cancel my hotel"]);
  });

  it("promotes without a verdictId on a boot with NO pg at all — always a fresh embed", async () => {
    const { ctx, embed } = makeCtx(); // no pgDeps
    const { controller } = await boot(ctx);
    const result = await controller.promote({ utterance: "cancel my hotel", cluster: "demo:out", family: "out" });
    expect(result.source).toBe("fresh-embed");
    expect(embed.calls).toEqual(["cancel my hotel"]);
    expect(await ctx.stores.anchorStore.load("text")).toHaveLength(1);
  });

  it("is loud on a boot without pgDeps when a verdictId is named", async () => {
    const { ctx } = makeCtx(); // no pg
    const { controller } = await boot(ctx);
    await expect(controller.promote({ ...BODY })).rejects.toBeInstanceOf(AdminRequiresPgError);
    await expect(controller.promote({ ...BODY })).rejects.toThrow(/promote.*needs pg storage/);
  });

  it("is loud when the verdictId names no row", async () => {
    const { controller } = await promoteOver({ corpus: [{ model_version: STUB_MODEL }] }); // no verdict row
    await expect(controller.promote({ ...BODY, verdictId: 999 })).rejects.toThrow(/999/);
    await expect(controller.promote({ ...BODY, verdictId: -1 })).rejects.toThrow(/-1/);
  });

  it("the promoted row is pack-less — no packId, no packVersion, on the response or in the store", async () => {
    const { controller, ctx } = await promoteOver({
      verdict: verdictRow(),
      corpus: [{ model_version: STUB_MODEL }],
    });
    const result = await controller.promote({ ...BODY });
    expect(Object.keys(result).sort()).toEqual(
      ["cluster", "corpusVersion", "id", "modality", "modelVersion", "source", "utterance"],
    );
    const stored = await ctx.stores.anchorStore.load("text");
    expect(stored).toHaveLength(1);
    expect("packId" in stored[0]).toBe(false);
    expect("packVersion" in stored[0]).toBe(false);
    // ...and it survives a sweep aimed at anything
    await ctx.stores.anchorStore.removeByPack("any_pack");
    expect(await ctx.stores.anchorStore.load("text")).toHaveLength(1);
  });

  it("discloses effectiveFamily when the cluster is NEW — the wiring scores it 'out' whatever was declared", async () => {
    const { controller } = await promoteOver({
      verdict: verdictRow(),
      corpus: [{ model_version: STUB_MODEL }],
    });

    // same shape as the create case: an unknown cluster with `family: "in"` — the exact
    // intent inversion the operator cannot see without the reply saying so
    const result = await controller.promote({ ...BODY, cluster: "travel:in", family: "in" });

    expect(result.effectiveFamily).toBe("out");
    expect(Object.keys(result).sort()).toEqual(
      ["cluster", "corpusVersion", "effectiveFamily", "id", "modality", "modelVersion", "source", "utterance"],
    );
  });

  it("honours an explicit text modality and the wiring's corpusVersion either way", async () => {
    const { controller } = await promoteOver({ verdict: verdictRow(), corpus: [{ model_version: "other-embed@2" }] });
    const result = await controller.promote({ ...BODY, modality: "text" });
    expect(result.modality).toBe("text");
    expect(result.corpusVersion).toBe(CORPUS_VERSION);
  });
});

// ─── the promote preview ───────────────────────────────────────────────────────

describe("GET promote-preview — what this verdict would become", () => {
  async function previewOver(opts: { verdict?: Record<string, unknown>; corpus?: Array<{ model_version: string }> } = {}) {
    const pg = fakePg(opts);
    const { ctx } = makeCtx({ pg: pg.deps });
    await seed(ctx.stores.anchorStore, { cluster: "demo:out", utterance: "write a poem", vector: unit(1) });
    await seed(ctx.stores.anchorStore, { cluster: "demo:in", utterance: "book a trip", vector: unit(0) });
    const { controller } = await boot(ctx);
    return { controller, pg, ctx };
  }

  it("returns the verdict subset, the gate's answer, a nearest suggestion, and the pack snippet", async () => {
    const { controller } = await previewOver({
      verdict: verdictRow(),
      corpus: [{ model_version: STUB_MODEL }],
    });

    const result: PromotePreview = await controller.promotePreview("7");

    expect(Object.keys(result).sort()).toEqual(["embeddingReusable", "packSnippet", "suggestion", "verdict"]);
    expect(result.verdict).toEqual({ id: 7, action: "redirect", leg: "embed-text", flagged: true, lang: "en" });
    expect(Object.keys(result.verdict).sort()).toEqual(["action", "flagged", "id", "lang", "leg"]);
    // the verdict's embedding IS basis vector 0, and "book a trip" is the unit(0) row
    expect(result.suggestion).toEqual({ cluster: "demo:in", family: "in", similarity: 1 });
    // `suggestion` is optional on the DTO — the toEqual above proved it present here, so the
    // key-set pin reads through NonNullable instead of narrowing by hand
    expect(Object.keys(result.suggestion as NonNullable<typeof result.suggestion>).sort()).toEqual(
      ["cluster", "family", "similarity"],
    );
    expect(result.embeddingReusable).toBe(true);

    const snippet = JSON.parse(result.packSnippet) as { cluster: string; family: string; utterances: string[] };
    expect(snippet.cluster).toBe("demo:in");
    expect(snippet.family).toBe("in");
    expect(snippet.utterances).toEqual(["book a trip"]);
  });

  it("reports the gate as closed when the corpus is stamped by another encoder", async () => {
    const { controller } = await previewOver({
      verdict: verdictRow(),
      corpus: [{ model_version: "other-embed@2" }],
    });
    const result = await controller.promotePreview("7");
    expect(result.embeddingReusable).toBe(false);
  });

  it("drops the suggestion — key absent, never null — when the verdict has no embedding", async () => {
    const { controller } = await previewOver({
      verdict: verdictRow({ embedding: null, embed_model: null }),
      corpus: [{ model_version: STUB_MODEL }],
    });
    const result = await controller.promotePreview("7");
    expect("suggestion" in result).toBe(false);
    expect(result.packSnippet.length).toBeGreaterThan(0);
    // and the snippet is still parseable — an empty template for the operator to fill
    const snippet = JSON.parse(result.packSnippet) as { cluster: string; family: string; utterances: string[] };
    expect(snippet.cluster).toBe("");
    expect(snippet.utterances).toEqual([]);
  });

  it("drops the suggestion when the store cannot search (no `nearest`) — and still previews", async () => {
    const memory = createMemoryStores();
    const pg = fakePg({ verdict: verdictRow() });
    const { ctx } = makeCtx({
      pg: pg.deps,
      // the optional `nearest` is simply not implemented on this store
      anchorStore: {
        load: (m) => memory.anchorStore.load(m),
        upsert: (row) => memory.anchorStore.upsert(row),
        remove: (id) => memory.anchorStore.remove(id),
        removeByPack: (id, o) => memory.anchorStore.removeByPack(id, o),
      },
    });
    const { controller } = await boot(ctx);
    const result = await controller.promotePreview("7");
    expect("suggestion" in result).toBe(false);
    expect(result.embeddingReusable).toBe(true);
  });

  it("is loud without pgDeps, and loud when the id names no row", async () => {
    const { ctx } = makeCtx(); // no pg
    const { controller } = await boot(ctx);
    await expect(controller.promotePreview("7")).rejects.toBeInstanceOf(AdminRequiresPgError);

    const pg = fakePg(); // pg, but no such row
    const { ctx: pgCtx } = makeCtx({ pg: pg.deps });
    const { controller: pgController } = await boot(pgCtx);
    await expect(pgController.promotePreview("999")).rejects.toThrow(/999/);
  });
});

// ─── the bodies' pipe ──────────────────────────────────────────────────────────

describe("the anchors bodies' pipe (read off the handlers, not a lookalike)", () => {
  const proto = AnchorAdminController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const pipeFor = (method: string): ValidationPipe => (Reflect.getMetadata(PIPES_METADATA, proto[method]) as ValidationPipe[])[0];
  const bodyMeta = (metatype: Type<unknown>): ArgumentMetadata => ({ type: "body", metatype, data: "" });
  const createPipe = pipeFor("create");
  const promotePipe = pipeFor("promote");

  it("rejects an unknown field on both bodies — forbidNonWhitelisted, naming the field", async () => {
    const offending = async (pipe: ValidationPipe, body: unknown, metatype: Type<unknown>): Promise<string> => {
      try {
        await pipe.transform(body, bodyMeta(metatype));
      } catch (err) {
        if (!(err instanceof BadRequestException)) throw err;
        return JSON.stringify((err.getResponse() as { message: unknown }).message);
      }
      return "accepted";
    };
    expect(await offending(createPipe, { utterance: "hi", cluster: "c", family: "in", vector: [1, 0] }, CreateAnchorBody)).toMatch(/vector/);
    expect(await offending(promotePipe, { utterance: "hi", cluster: "c", family: "in", packId: "p" }, PromoteBody)).toMatch(/packId/);
  });

  it("enforces the utterance bound, the family enum, and the text-only modality", async () => {
    await expect(createPipe.transform({ utterance: "", cluster: "c", family: "in" }, bodyMeta(CreateAnchorBody))).rejects.toThrow(BadRequestException);
    await expect(promotePipe.transform({ utterance: "x".repeat(4001), cluster: "c", family: "in" }, bodyMeta(PromoteBody))).rejects.toThrow(BadRequestException);
    await expect(createPipe.transform({ utterance: "hi", cluster: "c", family: "sideways" }, bodyMeta(CreateAnchorBody))).rejects.toThrow(BadRequestException);
    await expect(promotePipe.transform({ utterance: "hi", cluster: "c", family: "in", modality: "image" }, bodyMeta(PromoteBody))).rejects.toThrow(BadRequestException);
  });

  it("accepts valid bodies as real DTO instances — verdictId absent stays undefined", async () => {
    const body = (await createPipe.transform({ utterance: "hi", cluster: "demo:in", family: "in", modality: "text" }, bodyMeta(CreateAnchorBody))) as CreateAnchorBody;
    expect(body).toBeInstanceOf(CreateAnchorBody);
    expect(body).toEqual({ utterance: "hi", cluster: "demo:in", family: "in", modality: "text" });

    const promote = (await promotePipe.transform({ utterance: "hi", cluster: "demo:in", family: "in" }, bodyMeta(PromoteBody))) as PromoteBody;
    expect(promote).toBeInstanceOf(PromoteBody);
    expect(promote.verdictId).toBeUndefined();
  });

  it("rejects a non-integer verdictId before the ledger read ever runs", async () => {
    await expect(promotePipe.transform({ ...{ utterance: "hi", cluster: "c", family: "in" }, verdictId: 1.5 }, bodyMeta(PromoteBody))).rejects.toThrow(BadRequestException);
  });

  it("lives on the two POST handlers only — reads and deletes carry no pipe", () => {
    const pipes = (method: string) => (Reflect.getMetadata(PIPES_METADATA, proto[method]) ?? []) as unknown[];
    for (const method of ["create", "promote"]) {
      const [pipe, ...rest] = pipes(method);
      expect(rest).toEqual([]);
      expect(pipe).toBeInstanceOf(ValidationPipe);
    }
    for (const method of ["list", "near", "promotePreview", "remove", "sweepPack"]) {
      expect(pipes(method)).toEqual([]);
    }
  });
});

// ─── route + swagger metadata ──────────────────────────────────────────────────

describe("AnchorAdminController route and swagger metadata", () => {
  const proto = AnchorAdminController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const route = (method: string) => ({
    path: Reflect.getMetadata(PATH_METADATA, proto[method]),
    verb: Reflect.getMetadata(METHOD_METADATA, proto[method]),
  });

  it("declares the six routes under internal/guard/anchors", () => {
    expect(Reflect.getMetadata(PATH_METADATA, AnchorAdminController)).toBe("internal/guard/anchors");
    // `@Get()` with no argument is the collection root — Nest normalizes the empty path to "/"
    // in the metadata, which mounts the same URL as the brief's `GET ""`.
    expect(route("list")).toEqual({ path: "/", verb: RequestMethod.GET });
    expect(route("near")).toEqual({ path: "near", verb: RequestMethod.GET });
    expect(route("promotePreview")).toEqual({ path: "promote-preview", verb: RequestMethod.GET });
    expect(route("create")).toEqual({ path: "/", verb: RequestMethod.POST });
    expect(route("promote")).toEqual({ path: "promote", verb: RequestMethod.POST });
    expect(route("sweepPack")).toEqual({ path: "pack/:packId", verb: RequestMethod.DELETE });
    expect(route("remove")).toEqual({ path: ":id", verb: RequestMethod.DELETE });
  });

  it("declares pack/:packId BEFORE :id — the wildcard must not swallow the pack route", () => {
    // Nest matches routes in declaration order: a DELETE to pack/travel-pack would match a
    // ":id" handler declared first and delete an anchor named "pack/travel-pack" — nothing.
    const order = Object.getOwnPropertyNames(AnchorAdminController.prototype);
    expect(order.indexOf("sweepPack")).toBeLessThan(order.indexOf("remove"));
  });

  it("the promote route's Swagger description carries the centroid-TTL line", () => {
    // `@ApiOperation` parks its metadata under the same key @nestjs/swagger reads it back from
    // (the deep `dist/constants` export is behind the package's exports map, hence the literal).
    const operation = Reflect.getMetadata("swagger/apiOperation", proto.promote) as { description?: string };
    expect(operation.description).toMatch(/modeCacheTtlMs/);
    expect(operation.description).toMatch(/~15s/);
    expect(operation.description).toMatch(/no restart/);
  });

  it("Swagger documents the bodies and the row shape from runtime reflection", () => {
    const create = generateSchema(CreateAnchorBody);
    expect(Object.keys(create.schema.properties as Record<string, SchemaObject>).sort()).toEqual(
      ["cluster", "family", "modality", "packId", "packVersion", "utterance"],
    );
    expect(create.schema.required?.sort()).toEqual(["cluster", "family", "utterance"]);

    const promote = generateSchema(PromoteBody);
    expect(Object.keys(promote.schema.properties as Record<string, SchemaObject>).sort()).toEqual(
      ["cluster", "family", "modality", "utterance", "verdictId"],
    );
    expect(promote.schema.required?.sort()).toEqual(["cluster", "family", "utterance"]);
    const family = promote.schema.properties?.family as SchemaObject;
    expect(family.enum).toEqual(["in", "out"]);

    const row = generateSchema(AnchorRowDto);
    // `effectiveFamily` rides the write replies only — documented, optional, never required
    expect(Object.keys(row.schema.properties as Record<string, SchemaObject>).sort()).toEqual(
      ["cluster", "corpusVersion", "effectiveFamily", "id", "modality", "modelVersion", "packId", "packVersion", "utterance"],
    );
    expect(row.schema.required?.sort()).toEqual(
      ["cluster", "corpusVersion", "id", "modality", "modelVersion", "utterance"],
    );

    const preview = generateSchema(PromotePreview);
    expect(Object.keys(preview.schema.properties as Record<string, SchemaObject>).sort()).toEqual(
      ["embeddingReusable", "packSnippet", "suggestion", "verdict"],
    );
    const list = generateSchema(AnchorListResult);
    expect((list.schema.properties?.anchors as SchemaObject).type).toBe("array");

    const suspects = generateSchema(SuspectsResult);
    expect(Object.keys(suspects.schema.properties as Record<string, SchemaObject>).sort()).toEqual(["anchors", "verdictId"]);
  });
});
