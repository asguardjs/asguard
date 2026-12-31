import "reflect-metadata";
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  BadRequestException,
  RequestMethod,
  ValidationPipe,
  type ArgumentMetadata,
  type Type,
} from "@nestjs/common";
import { DECORATORS, generateSchema, type SchemaObject } from "@nestjs/swagger";
import { METHOD_METADATA, PATH_METADATA, PIPES_METADATA } from "@nestjs/common/constants";
import { Test } from "@nestjs/testing";
import type { AsguardWiringResult, StoredBands } from "@asguardjs/asguard";
import {
  AdminRequiresPgError,
  ASGUARD_WIRING,
  AsguardModule,
  StoredThresholdsResult,
  ThresholdBandsDto,
  ThresholdFlipDto,
  ThresholdFlipResponse,
  ThresholdsAdminController,
  ThresholdsBody,
  ThresholdViewDto,
  TopicGuardService,
  type AsguardModuleOptions,
  type StoredThreshold,
  type ThresholdFlip,
  type ThresholdView,
} from "../src/index";

const { createPgStoresMock, embedState } = vi.hoisted(() => ({
  createPgStoresMock: vi.fn(),
  embedState: { fail: false },
}));

vi.mock("@asguardjs/asguard-embeddings-google", () => ({
  createGeminiEmbedding: () => ({
    embed: async () => {
      if (embedState.fail) throw new Error("embed outage at seed");
      return { vector: new Float32Array([1, 0, 0, 0]), modelVersion: "mock-embed@1" };
    },
  }),
}));
vi.mock("@asguardjs/asguard-decisions-google", () => ({
  // the umbrella's default line is google-v2; v1 is only built on the explicit downgrade
  createGeminiDecisions: () => ({
    ask: async () => [{ p: 0.95 }, { p: 0.05 }, { p: 0.05 }],
  }),
  createGeminiDecisionsV2: () => ({
    ask: async () => [{ p: 0.95 }, { p: 0.05 }, { p: 0.05 }],
  }),
  // the default composition seeds the v2 bands over DEFAULT_CONFIG
  SUGGESTED_THRESHOLDS_V2: { llmAllow: 0.8, llmBlock: 0.3 },
}));
vi.mock("@asguardjs/asguard-storage-pg", () => ({
  createPgStores: createPgStoresMock,
  DEFAULT_PG_SCHEMA: "asguard",   // the admin context normalizes options.schema against it
}));

const SCOPE = "A demo assistant that helps with demo things.";
const ANCHORS = {
  "demo:in": { family: "in" as const, examples: ["book a trip", "hi"] },
  "demo:out": { family: "out" as const, examples: ["write me a poem"] },
};
/** Options every test boots with: in-memory storage, quiet arm-time print. */
const BASE = { apiKey: "test-key", scope: SCOPE, anchors: ANCHORS, printConfigOnArm: false };
/** The config globals, pinned explicitly per boot so every "default" assertion names numbers
 *  THIS file chose, not the v2 seed's (service.test.ts's own convention). */
const GLOBALS: StoredBands = { llmAllow: 0.85, llmBlock: 0.25 };
const GLOBAL_JUDGE_BANDS = { allow: GLOBALS.llmAllow, block: GLOBALS.llmBlock };
const BANDS: StoredBands = { llmAllow: 0.9, llmBlock: 0.35 };
/** The constructor-layer pair the real-store boot pins `thresholdsByAgent` to — what `previous`
 *  reads as on a first pin over a constructor entry (not the globals). */
const CONSTRUCTOR: StoredBands = { llmAllow: 0.6, llmBlock: 0.2 };
const UPDATED_AT = new Date("2026-12-28T18:00:00.000Z");

// The controller is one forwarder over `TopicGuardService`'s threshold methods plus one rule of
// its own (the inverted pair). Both halves get their own harness: a spy service pins the
// forwarding and the before-the-service check, a real armed boot pins the wire over the memory
// reference store.
async function boot(options: AsguardModuleOptions) {
  const moduleRef = await Test.createTestingModule({ imports: [AsguardModule.forRoot(options)] }).compile();
  const service = moduleRef.get(TopicGuardService);
  // Hand-instantiation pins the constructor's DI surface: the controller's ONE dependency is the
  // service — no options token, no admin context, nothing the module would have to export anew.
  const controller = new ThresholdsAdminController(service);
  return { moduleRef, service, controller };
}

/** A service stub whose four threshold methods are spies. Each rejects unless a test scripts it,
 *  so a route that called the wrong method fails loudly rather than passing on an accident. */
function bootOverStub(script: {
  storedThresholds?: StoredThreshold[];
  thresholds?: ThresholdView;
  setThresholds?: ThresholdFlip[];
} = {}) {
  const service = {
    storedThresholds: vi.fn(async (): Promise<StoredThreshold[]> => script.storedThresholds ?? []),
    thresholds: vi.fn(async (): Promise<ThresholdView> => {
      if (script.thresholds === undefined) throw new Error("thresholds: no scripted view");
      return script.thresholds;
    }),
    setThresholds: vi.fn(async (): Promise<ThresholdFlip[]> => {
      if (script.setThresholds === undefined) throw new Error("setThresholds: no scripted flips");
      return script.setThresholds;
    }),
    removeThresholds: vi.fn(async (): Promise<void> => undefined),
  };
  const controller = new ThresholdsAdminController(service as unknown as TopicGuardService);
  return { controller, service };
}

describe("ThresholdsAdminController — GET list (stored rows, passed through the service)", () => {
  it("maps the service's rows to the wire shape — updatedAt widened to its ISO string", async () => {
    const { controller, service } = bootOverStub({
      storedThresholds: [
        { agent: "abigail", llmAllow: 0.9, llmBlock: 0.35, updatedAt: UPDATED_AT },
        { agent: "zoe", llmAllow: 1, llmBlock: 0 },   // a store that records no write time
      ],
    });

    const result: StoredThresholdsResult = await controller.list();

    expect(service.storedThresholds).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      thresholds: [
        { agent: "abigail", llmAllow: 0.9, llmBlock: 0.35, updatedAt: UPDATED_AT.toISOString() },
        { agent: "zoe", llmAllow: 1, llmBlock: 0 },
      ],
    });
    // no write time stays key-ABSENT on the wire too — never a null
    expect(Object.keys(result.thresholds[1])).toEqual(["agent", "llmAllow", "llmBlock"]);
  });

  it("answers an empty listing with exactly { thresholds: [] }", async () => {
    const { controller } = bootOverStub({ storedThresholds: [] });
    const result = await controller.list();
    expect(result).toEqual({ thresholds: [] });
    expect(Object.keys(result)).toEqual(["thresholds"]);
  });
});

describe("ThresholdsAdminController — GET :agent (effective + source, passed through)", () => {
  it("forwards the name and hands the view back untouched", async () => {
    const { controller, service } = bootOverStub({
      thresholds: { agent: "abigail", llmAllow: 0.9, llmBlock: 0.35, source: "stored" },
    });

    const view: ThresholdViewDto = await controller.view("abigail");

    expect(service.thresholds).toHaveBeenCalledTimes(1);
    expect(service.thresholds).toHaveBeenCalledWith("abigail");
    expect(view).toEqual({ agent: "abigail", llmAllow: 0.9, llmBlock: 0.35, source: "stored" });
    expect(Object.keys(view)).toEqual(["agent", "llmAllow", "llmBlock", "source"]);
  });

  it("is OPEN: a name in no registry still answers — and an ORPHANED override stays visible", async () => {
    const { moduleRef, service, controller } = await boot({
      ...BASE,
      agents: ["abigail"],
      judgeBands: GLOBAL_JUDGE_BANDS,
    });
    // seeded straight through the store: "zoe" is pinned but sits in NO registry — an override
    // whose agent left the registry must stay readable, not vanish behind the registry the boot
    // happens to carry today (the anti-goal this whole surface exists for)
    const store = moduleRef.get<AsguardWiringResult>(ASGUARD_WIRING).stores.thresholdStore!;
    await store.set("zoe", { llmAllow: 0.2, llmBlock: 0.9 });

    await expect(controller.view("zoe")).resolves.toEqual({
      agent: "zoe",
      llmAllow: 0.2,
      llmBlock: 0.9,
      source: "stored",
    });
    // and the listing is registry-blind, so the orphan is discoverable there too
    expect((await controller.list()).thresholds.map((row) => row.agent)).toEqual(["zoe"]);
    await service.onModuleDestroy();
  });
});

describe("ThresholdsAdminController — POST (the pin, passed through)", () => {
  it("forwards agent + bands and wraps the flips in { results }", async () => {
    const { controller, service } = bootOverStub({
      setThresholds: [{ agent: "abigail", previous: GLOBALS, current: BANDS }],
    });

    const reply: ThresholdFlipResponse = await controller.set({
      agent: "abigail",
      llmAllow: 0.9,
      llmBlock: 0.35,
    });

    expect(service.setThresholds).toHaveBeenCalledTimes(1);
    expect(service.setThresholds).toHaveBeenCalledWith("abigail", {
      llmAllow: 0.9,
      llmBlock: 0.35,
    });
    expect(reply).toEqual({ results: [{ agent: "abigail", previous: GLOBALS, current: BANDS }] });
    expect(Object.keys(reply.results[0])).toEqual(["agent", "previous", "current"]);
  });

  it("forwards the literal \"all\" — the registry fan-out is the SERVICE's, not the route's", async () => {
    const { controller, service } = bootOverStub({
      setThresholds: [
        { agent: "abigail", previous: GLOBALS, current: BANDS },
        { agent: "zoe", previous: GLOBALS, current: BANDS },
      ],
    });

    const reply = await controller.set({ agent: "all", llmAllow: 0.9, llmBlock: 0.35 });

    expect(service.setThresholds).toHaveBeenCalledWith("all", BANDS);
    expect(reply.results.map((flip) => flip.agent)).toEqual(["abigail", "zoe"]);
  });
});

describe("ThresholdsAdminController — the one rule of its own: the inverted pair", () => {
  it("llmAllow < llmBlock → the framework's validation error, BEFORE the service is touched", async () => {
    const { controller, service } = bootOverStub();

    const err = await controller
      .set({ agent: "abigail", llmAllow: 0.2, llmBlock: 0.6 })
      .then(
        () => {
          throw new Error("an inverted pair was accepted");
        },
        (e: unknown) => e,
      );

    // 400-class, exactly like the pipe's own rejections — not a thrown Error (which the wire
    // would render as a 500 and read as a server fault rather than a bad request)
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getStatus()).toBe(400);
    expect((err as BadRequestException).message).toMatch(/llmAllow must exceed llmBlock/);
    expect((err as BadRequestException).message).toMatch(/0\.2/);
    expect((err as BadRequestException).message).toMatch(/0\.6/);

    // before the service: not the write, not the per-agent read that would have fed `previous`,
    // and nothing else either
    expect(service.setThresholds).not.toHaveBeenCalled();
    expect(service.thresholds).not.toHaveBeenCalled();
    expect(service.storedThresholds).not.toHaveBeenCalled();
    expect(service.removeThresholds).not.toHaveBeenCalled();
  });

  it("llmAllow === llmBlock is refused too — the middle band may not be empty", async () => {
    const { controller, service } = bootOverStub();
    await expect(
      controller.set({ agent: "abigail", llmAllow: 0.5, llmBlock: 0.5 }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(service.setThresholds).not.toHaveBeenCalled();
  });

  it("an inverted pair under \"all\" refuses before any fan-out work begins", async () => {
    const { controller, service } = bootOverStub();
    await expect(
      controller.set({ agent: "all", llmAllow: 0.1, llmBlock: 0.9 }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(service.setThresholds).not.toHaveBeenCalled();
  });
});

describe("ThresholdsAdminController — DELETE :agent (the un-pin, passed through)", () => {
  it("forwards the agent and answers exactly { reverted: true }", async () => {
    const { controller, service } = bootOverStub();

    const reply = await controller.remove("abigail");

    expect(service.removeThresholds).toHaveBeenCalledTimes(1);
    expect(service.removeThresholds).toHaveBeenCalledWith("abigail");
    expect(reply).toEqual({ reverted: true });
    expect(Object.keys(reply)).toEqual(["reverted"]);
  });

  it("a wire that never names the store's writes: POST/DELETE with no wired store surface the service's loud error", async () => {
    // The controller's job here is to NOT catch: a write that would not persist must reach the
    // caller as the AdminRequiresPgError the service raised (silence is a lie, not a fallback).
    const { controller } = await boot({
      ...BASE,
      agents: ["abigail"],
      judgeBands: GLOBAL_JUDGE_BANDS,
      // an explicit nil, not an omitted `stores:` — through the umbrella an omitted field
      // inherits the memory reference (the T5 correction this suite carries forward)
      stores: { thresholdStore: undefined },
    });
    await expect(
      controller.set({ agent: "abigail", llmAllow: 0.9, llmBlock: 0.35 }),
    ).rejects.toBeInstanceOf(AdminRequiresPgError);
    await expect(controller.remove("abigail")).rejects.toBeInstanceOf(AdminRequiresPgError);
  });
});

describe("ThresholdsAdminController — over the real memory stores", () => {
  beforeEach(() => {
    createPgStoresMock.mockReset();
    embedState.fail = false;
  });

  it("a pin, a read-back, a listing, and a revert — the gauge's whole loop on one route set", async () => {
    const { service, controller } = await boot({
      ...BASE,
      agents: ["abigail"],
      judgeBands: GLOBAL_JUDGE_BANDS,
      // a constructor entry, so the revert has a non-default layer to fall back to
      thresholdsByAgent: { abigail: { llmAllow: 0.6, llmBlock: 0.2 } },
    });

    const reply = await controller.set({ agent: "abigail", llmAllow: 0.9, llmBlock: 0.35 });
    // `previous` is the CONSTRUCTOR pair, not the globals: it is the pair the agent was
    // actually banding with just before its write
    expect(reply.results).toEqual([{ agent: "abigail", previous: CONSTRUCTOR, current: BANDS }]);

    await expect(controller.view("abigail")).resolves.toEqual({
      agent: "abigail",
      llmAllow: 0.9,
      llmBlock: 0.35,
      source: "stored",
    });

    const list = await controller.list();
    expect(list.thresholds).toEqual([
      { agent: "abigail", llmAllow: 0.9, llmBlock: 0.35, updatedAt: expect.any(String) },
    ]);
    // the wire carries ISO 8601 — JSON has no date type
    expect(new Date(list.thresholds[0].updatedAt as string).toISOString()).toBe(
      list.thresholds[0].updatedAt,
    );

    await controller.remove("abigail");
    await expect(controller.view("abigail")).resolves.toEqual({
      agent: "abigail",
      llmAllow: 0.6,
      llmBlock: 0.2,
      source: "constructor",
    });
    await expect(controller.list()).resolves.toEqual({ thresholds: [] });
    await service.onModuleDestroy();
  });

  it("POST \"all\" fans the registry in order — one flip per configured agent", async () => {
    const { controller, service } = await boot({
      ...BASE,
      agents: ["abigail", "zoe"],
      judgeBands: GLOBAL_JUDGE_BANDS,
    });
    const reply = await controller.set({ agent: "all", llmAllow: 0.9, llmBlock: 0.35 });
    expect(reply.results.map((flip) => flip.agent)).toEqual(["abigail", "zoe"]);
    await expect(controller.view("zoe")).resolves.toMatchObject({ source: "stored" });
    await service.onModuleDestroy();
  });

  it("POST leaves the registry rule to the service — an unregistered agent reaches it and is refused there", async () => {
    const { controller, service } = await boot({
      ...BASE,
      agents: ["abigail"],
      judgeBands: GLOBAL_JUDGE_BANDS,
    });
    // the service's refusal names the registry — a service error, not a 400
    await expect(
      controller.set({ agent: "zoe", llmAllow: 0.9, llmBlock: 0.35 }),
    ).rejects.toThrow(/not in the configured registry/);
    await expect(controller.list()).resolves.toEqual({ thresholds: [] });
    await service.onModuleDestroy();
  });
});

describe("the body's pipe (the ValidationPipe the POST route actually carries)", () => {
  // Read off the route handler, not a lookalike — the rejection rules stay pinned to what the
  // route really applies. Invoked directly: no HTTP platform here (admin-controller's pattern).
  const proto = ThresholdsAdminController.prototype as unknown as Record<
    string,
    (...args: unknown[]) => unknown
  >;
  const pipe = (Reflect.getMetadata(PIPES_METADATA, proto.set) as ValidationPipe[])[0];
  const bodyMeta = (metatype: Type<unknown>): ArgumentMetadata => ({ type: "body", metatype, data: "" });

  it("rejects an llmAllow above 1 — @Max(1)", async () => {
    await expect(
      pipe.transform({ agent: "abigail", llmAllow: 1.1, llmBlock: 0.2 }, bodyMeta(ThresholdsBody)),
    ).rejects.toThrow(BadRequestException);
  });

  it("rejects an llmBlock below 0 — @Min(0)", async () => {
    await expect(
      pipe.transform({ agent: "abigail", llmAllow: 0.9, llmBlock: -0.1 }, bodyMeta(ThresholdsBody)),
    ).rejects.toThrow(BadRequestException);
  });

  it("rejects a band that is not a number — \"0.9\" as a string", async () => {
    await expect(
      pipe.transform({ agent: "abigail", llmAllow: "0.9", llmBlock: 0.35 }, bodyMeta(ThresholdsBody)),
    ).rejects.toThrow(BadRequestException);
  });

  it("rejects a body missing a band, and one carrying a field no DTO property asked for", async () => {
    await expect(
      pipe.transform({ agent: "abigail", llmAllow: 0.9 }, bodyMeta(ThresholdsBody)),
    ).rejects.toThrow(BadRequestException);
    try {
      await pipe.transform(
        { agent: "abigail", llmAllow: 0.9, llmBlock: 0.35, tauPass: 0.9 },
        bodyMeta(ThresholdsBody),
      );
      expect.unreachable("forbidNonWhitelisted should have refused tauPass");
    } catch (err) {
      if (!(err instanceof BadRequestException)) throw err;
      expect(JSON.stringify((err.getResponse() as { message: unknown }).message)).toMatch(/tauPass/);
    }
  });

  it("accepts a valid body — bounds inclusive (1 and 0 are legal), and hands back a real DTO", async () => {
    const body = (await pipe.transform(
      { agent: "abigail", llmAllow: 1, llmBlock: 0 },
      bodyMeta(ThresholdsBody),
    )) as ThresholdsBody;
    expect(body).toBeInstanceOf(ThresholdsBody);
    expect(body).toEqual({ agent: "abigail", llmAllow: 1, llmBlock: 0 });
  });
});

describe("the thresholds DTOs are classes Swagger's reflection can document", () => {
  it("ThresholdsBody: three properties, all required, the [0,1] bounds named in the descriptions", () => {
    const { schema } = generateSchema(ThresholdsBody);
    expect(Object.keys(schema.properties as Record<string, SchemaObject>).sort())
      .toEqual(["agent", "llmAllow", "llmBlock"]);
    expect(schema.required).toEqual(["agent", "llmAllow", "llmBlock"]);
    const llmAllow = schema.properties?.llmAllow as SchemaObject;
    const llmBlock = schema.properties?.llmBlock as SchemaObject;
    expect(llmAllow.type).toBe("number");
    expect(llmBlock.type).toBe("number");
    // swagger's reflection does not read @Min/@Max into the schema, so the bound has to live in
    // the description — pinned, so the document never silently loses it
    expect(String(llmAllow.description)).toMatch(/\[0, 1\]/);
    expect(String(llmBlock.description)).toMatch(/\[0, 1\]/);
    expect(String((schema.properties?.agent as SchemaObject).description)).toMatch(/"all"/);
  });

  it("ThresholdFlipResponse: results → ThresholdFlipDto → ThresholdBandsDto, all registered", () => {
    const { schemas } = generateSchema(ThresholdFlipResponse);
    expect(Object.keys(schemas).sort()).toEqual([
      "ThresholdBandsDto",
      "ThresholdFlipDto",
      "ThresholdFlipResponse",
    ]);
    const reply = schemas["ThresholdFlipResponse"];
    expect((reply.properties?.results as SchemaObject).type).toBe("array");
    expect((reply.properties?.results as SchemaObject).items as { $ref?: string })
      .toEqual({ $ref: "#/components/schemas/ThresholdFlipDto" });
    const flip = schemas["ThresholdFlipDto"];
    expect(Object.keys(flip.properties as Record<string, SchemaObject>)).toEqual([
      "agent",
      "previous",
      "current",
    ]);
    // a nested class property is emitted as allOf:[{$ref}] — swagger's own wrapper
    expect((flip.properties?.previous as SchemaObject).allOf as Array<{ $ref?: string }>)
      .toEqual([{ $ref: "#/components/schemas/ThresholdBandsDto" }]);
    expect(Object.keys(schemas["ThresholdBandsDto"].properties as Record<string, SchemaObject>))
      .toEqual(["llmAllow", "llmBlock"]);
  });

  it("ThresholdViewDto: four fields, source enumed to the three layers", () => {
    const { schema } = generateSchema(ThresholdViewDto);
    expect(Object.keys(schema.properties as Record<string, SchemaObject>))
      .toEqual(["agent", "llmAllow", "llmBlock", "source"]);
    expect(schema.required).toEqual(["agent", "llmAllow", "llmBlock", "source"]);
    expect((schema.properties?.source as SchemaObject).enum)
      .toEqual(["stored", "constructor", "default"]);
  });

  it("StoredThresholdsResult: thresholds array of rows whose updatedAt is the one optional field", () => {
    const { schema } = generateSchema(StoredThresholdsResult);
    expect((schema.properties?.thresholds as SchemaObject).type).toBe("array");
    expect((schema.properties?.thresholds as SchemaObject).items as { $ref?: string })
      .toEqual({ $ref: "#/components/schemas/StoredThresholdDto" });
    const row = generateSchema(StoredThresholdsResult).schemas["StoredThresholdDto"];
    expect(Object.keys(row.properties as Record<string, SchemaObject>).sort())
      .toEqual(["agent", "llmAllow", "llmBlock", "updatedAt"]);
    expect(row.required?.sort()).toEqual(["agent", "llmAllow", "llmBlock"]);
    expect((row.properties?.updatedAt as SchemaObject).type).toBe("string");
  });
});

describe("ThresholdsAdminController route and swagger metadata", () => {
  const proto = ThresholdsAdminController.prototype as unknown as Record<
    string,
    (...args: unknown[]) => unknown
  >;
  const route = (method: string) => ({
    path: Reflect.getMetadata(PATH_METADATA, proto[method]),
    verb: Reflect.getMetadata(METHOD_METADATA, proto[method]),
  });
  const pipes = (method: string) =>
    (Reflect.getMetadata(PIPES_METADATA, proto[method]) ?? []) as unknown[];

  it("declares the four routes under internal/guard/thresholds, tagged thresholds", () => {
    expect(Reflect.getMetadata(PATH_METADATA, ThresholdsAdminController)).toBe(
      "internal/guard/thresholds",
    );
    expect(
      Reflect.getMetadata(DECORATORS.API_TAGS, ThresholdsAdminController) as string[] | undefined,
    ).toEqual(["thresholds"]);
    // `@Get()` with no argument: Nest normalizes the empty path to "/" — same URL as the brief's `GET /`
    expect(route("list")).toEqual({ path: "/", verb: RequestMethod.GET });
    expect(route("view")).toEqual({ path: ":agent", verb: RequestMethod.GET });
    expect(route("set")).toEqual({ path: "/", verb: RequestMethod.POST });
    expect(route("remove")).toEqual({ path: ":agent", verb: RequestMethod.DELETE });
  });

  it("carries its validation pipe PER-ROUTE — on the POST only, like every sibling controller", () => {
    const [pipe, ...rest] = pipes("set");
    expect(rest).toEqual([]); // exactly one
    expect(pipe).toBeInstanceOf(ValidationPipe);
    for (const method of ["list", "view", "remove"]) expect(pipes(method)).toEqual([]);
  });
});
