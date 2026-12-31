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
import { createMemoryStores } from "@asguardjs/asguard-core";
import type { Verdict } from "@asguardjs/asguard";
import {
  ASGUARD_OPTIONS,
  AsguardModule,
  CheckBody,
  CheckResult,
  GuardAdminController,
  SetModeBody,
  TopicGuardService,
  type AsguardModuleOptions,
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

// Boots the real module (cascade armed over the in-memory reference stores), then builds the
// controller directly off the resolved service + options — no HTTP platform; hand-instantiation
// pins the constructor's DI surface.
async function boot(options: AsguardModuleOptions) {
  const moduleRef = await Test.createTestingModule({ imports: [AsguardModule.forRoot(options)] }).compile();
  const controller = new GuardAdminController(
    moduleRef.get(TopicGuardService),
    moduleRef.get(ASGUARD_OPTIONS),
  );
  return { moduleRef, service: moduleRef.get(TopicGuardService), controller };
}

// The /check tests stub the SERVICE, not the verdict: the route's contract is the
// verdict→CheckResult mapping, tested against a scripted verdict with a plain options literal.
async function bootOverStub(guard: { check: (input: unknown) => Promise<Verdict> }) {
  const controller = new GuardAdminController(
    guard as unknown as TopicGuardService,
    { ...BASE, agents: ["abigail"] },
  );
  return { controller, guard };
}

/** The verdict a stubbed guard hands back — only its presence matters to the forwarding tests. */
const VERDICT_ALLOW: Verdict = {
  action: "allow",
  confidence: 1,
  leg: "decisions",
  modality: "image",
  latencyMs: 2,
  flagged: false,
};

describe("GuardAdminController", () => {
  beforeEach(() => {
    createPgStoresMock.mockReset();
    embedState.fail = false;
  });

  it("GET status lists the registry agents with their modes", async () => {
    const { controller, service } = await boot({ ...BASE, agents: ["abigail"], mode: "shadow" });
    // an absent row reports the config's defaultMode
    await expect(controller.status()).resolves.toEqual([{ agent: "abigail", mode: "shadow" }]);
    await service.setMode("abigail", "enforce");
    await expect(controller.status()).resolves.toEqual([{ agent: "abigail", mode: "enforce" }]);
  });

  it("GET mode/:agent returns the row", async () => {
    const { controller, service } = await boot({ ...BASE, agents: ["abigail"], mode: "shadow" });
    await expect(controller.mode("abigail")).resolves.toEqual({ agent: "abigail", mode: "shadow" });
    await service.setMode("abigail", "disabled");
    await expect(controller.mode("abigail")).resolves.toEqual({ agent: "abigail", mode: "disabled" });
  });

  it("POST mode flips one agent — previous/current/appliedAt present", async () => {
    const { controller, service } = await boot({ ...BASE, agents: ["abigail"], mode: "shadow" });
    const { results } = await controller.setMode({ agent: "abigail", mode: "enforce" });
    expect(results).toHaveLength(1);
    expect(results[0].agent).toBe("abigail");
    expect(results[0].previous).toBe("shadow");
    expect(results[0].current).toBe("enforce");
    expect(results[0].appliedAt).toBeInstanceOf(Date);
    await expect(service.mode("abigail")).resolves.toBe("enforce");
  });

  it("POST mode 'all' fans out over the registry — one result per configured agent", async () => {
    const { controller, service } = await boot({
      ...BASE,
      agents: ["abigail", "zoe"],
      mode: "shadow",
    });
    const { results } = await controller.setMode({ agent: "all", mode: "enforce" });
    expect(results.map((r) => r.agent)).toEqual(["abigail", "zoe"]);
    for (const flip of results) {
      expect(flip.previous).toBe("shadow");
      expect(flip.current).toBe("enforce");
      expect(flip.appliedAt).toBeInstanceOf(Date);
    }
    await expect(service.mode("abigail")).resolves.toBe("enforce");
    await expect(service.mode("zoe")).resolves.toBe("enforce");
  });

  it("POST mode 'all' with no registry configured → throws naming the registry requirement", async () => {
    const { controller } = await boot(BASE); // no `agents`
    await expect(controller.setMode({ agent: "all", mode: "enforce" })).rejects.toThrow(/registry/);
    await expect(controller.setMode({ agent: "all", mode: "enforce" })).rejects.toThrow(/agents/);
  });

  it("POST mode with an unknown single agent → throws naming the configured agents", async () => {
    const { controller } = await boot({ ...BASE, agents: ["abigail"], mode: "shadow" });
    await expect(controller.setMode({ agent: "someone-else", mode: "enforce" })).rejects.toThrow(
      /abigail/,
    );
  });

  it("POST mode 'all' with an empty registry is rejected too", async () => {
    const { controller } = await boot({ ...BASE, agents: [], mode: "shadow" });
    await expect(controller.setMode({ agent: "all", mode: "enforce" })).rejects.toThrow(/registry/);
  });

  it("POST mode's reply carries exactly the flip keys — the shape a consumer's UI renders", async () => {
    const { controller } = await boot({ ...BASE, agents: ["abigail"], mode: "shadow" });
    const { results } = await controller.setMode({ agent: "abigail", mode: "enforce" });
    expect(Object.keys(results[0]).sort()).toEqual(["agent", "appliedAt", "current", "previous"]);
  });
});

describe("POST check (the /check route)", () => {
  beforeEach(() => {
    createPgStoresMock.mockReset();
    embedState.fail = false;
  });

  it("maps a verdict to CheckResult by explicit pick — exactly those seven fields", async () => {
    const verdict: Verdict = {
      action: "redirect",
      confidence: 0.42,
      leg: "embed-text",
      modality: "text",
      latencyMs: 3,
      flagged: false,
      reason: "out of scope",
      bands: { simIn: 0.83, simOut: 0.02, embedBand: "block", decisionsP: 0.1, decisionsBand: "abstain" },
      signals: { suspicion: "internal-only" },
    };
    const guard = { check: vi.fn(async () => verdict) };
    const { controller } = await bootOverStub(guard);

    const result = await controller.check({ agent: "abigail", message: "hi", identityKey: "u1" });

    expect(guard.check).toHaveBeenCalledWith({ text: "hi", identityKey: "u1", agent: "abigail" });
    // the three band fields are FLATTENED — CheckResult has no nested `bands` object
    expect(result).toEqual({
      action: "redirect",
      leg: "embed-text",
      flagged: false,
      reason: "out of scope",
      simIn: 0.83,
      simOut: 0.02,
      embedBand: "block",
    });
    expect(Object.keys(result).sort())
      .toEqual(["action", "embedBand", "flagged", "leg", "reason", "simIn", "simOut"]);
  });

  it("omits what the verdict has no answer for — absent, never null", async () => {
    const verdict: Verdict = {
      action: "allow",
      confidence: 1,
      leg: "orchestrator",
      modality: "text",
      latencyMs: 0,
      flagged: true,
    };
    const guard = { check: vi.fn(async () => verdict) };
    const { controller } = await bootOverStub(guard);

    const result = await controller.check({ agent: "abigail", message: "hi" });
    expect(Object.keys(result).sort()).toEqual(["action", "flagged", "leg"]);
    for (const absent of ["reason", "simIn", "simOut", "embedBand"]) {
      expect(absent in result).toBe(false);
    }
    // an absent identityKey reaches the service as the empty key
    expect(guard.check).toHaveBeenCalledWith({ text: "hi", identityKey: "", agent: "abigail" });
  });

  it("forwards the file-turn fields only when the console named them", async () => {
    const guard = { check: vi.fn(async () => VERDICT_ALLOW) };
    const { controller } = await bootOverStub(guard);

    const attachments = [{ kind: "image" as const, mimeType: "image/png", data: "aGkh" }];
    await controller.check({
      agent: "abigail",
      message: "what hotel is this?",
      modality: "image",
      attachments,
    });
    expect(guard.check).toHaveBeenCalledWith({
      text: "what hotel is this?",
      identityKey: "",
      agent: "abigail",
      modality: "image",
      attachments,
    });

    // a text turn forwards exactly what it always did — no modality key fabricated
    await controller.check({ agent: "abigail", message: "hi" });
    expect(guard.check).toHaveBeenLastCalledWith({ text: "hi", identityKey: "", agent: "abigail" });
  });

  it("through a real armed cascade the reply stays inside CheckResult's declared fields", async () => {
    const { controller, service } = await boot({ ...BASE, agents: ["abigail"], mode: "shadow" });
    const result = await controller.check({ agent: "abigail", message: "book a trip" });
    expect(result.action).toBe("allow");
    const DECLARED = ["action", "leg", "flagged", "reason", "simIn", "simOut", "embedBand"];
    for (const key of Object.keys(result)) expect(DECLARED).toContain(key);
    for (const internal of ["confidence", "modality", "latencyMs", "bands", "signals"]) {
      expect(Object.keys(result)).not.toContain(internal);
    }
    await service.onModuleDestroy();
  });
});

describe("the bodies' pipe (the ValidationPipe the POST routes actually carry)", () => {
  // The pipe under test is read off the route handler, not a lookalike — the rejection rules
  // stay pinned to what the route really applies. Invoked directly: no HTTP platform here.
  const handlerPipe = (method: string): ValidationPipe => {
    const proto = GuardAdminController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
    return (Reflect.getMetadata(PIPES_METADATA, proto[method]) as ValidationPipe[])[0];
  };
  const pipe = handlerPipe("check");
  const bodyMeta = (metatype: Type<unknown>): ArgumentMetadata => ({ type: "body", metatype, data: "" });

  it("rejects an unknown field on both bodies — forbidNonWhitelisted, naming the field", async () => {
    // The pipe's message is generic — the offending field is named in the RESPONSE body.
    const namesField = async (body: unknown, metatype: Type<unknown>): Promise<string> => {
      try {
        await pipe.transform(body, bodyMeta(metatype));
      } catch (err) {
        if (!(err instanceof BadRequestException)) throw err;
        return JSON.stringify((err.getResponse() as { message: unknown }).message);
      }
      return "accepted"; // never reached — the pipe is expected to reject both
    };
    expect(await namesField({ agent: "abigail", mode: "enforce", bot: true }, SetModeBody)).toMatch(/bot/);
    expect(await namesField({ agent: "abigail", message: "hi", spoofed: 1 }, CheckBody)).toMatch(/spoofed/);
  });

  it("rejects an empty message — @Length(1,4000)", async () => {
    await expect(
      pipe.transform({ agent: "abigail", message: "" }, bodyMeta(CheckBody)),
    ).rejects.toThrow(BadRequestException);
  });

  it("rejects a message over the 4000-character ceiling", async () => {
    await expect(
      pipe.transform({ agent: "abigail", message: "x".repeat(4001) }, bodyMeta(CheckBody)),
    ).rejects.toThrow(BadRequestException);
  });

  it("rejects a mode outside the three GuardMode values", async () => {
    await expect(
      pipe.transform({ agent: "abigail", mode: "on" }, bodyMeta(SetModeBody)),
    ).rejects.toThrow(BadRequestException);
  });

  it("accepts a valid body and hands the handler a real DTO instance", async () => {
    const body = (await pipe.transform({ agent: "abigail", message: "hi" }, bodyMeta(CheckBody))) as CheckBody;
    expect(body).toBeInstanceOf(CheckBody);
    expect(body).toEqual({ agent: "abigail", message: "hi" });
    // an omitted identityKey is undefined — never a fabricated null or empty string
    expect(body.identityKey).toBeUndefined();
    const mode = (await pipe.transform({ agent: "abigail", mode: "shadow" }, bodyMeta(SetModeBody))) as SetModeBody;
    expect(mode).toBeInstanceOf(SetModeBody);
    expect(mode).toEqual({ agent: "abigail", mode: "shadow" });
  });

  it("accepts a captioned file turn — modality and nested attachments validated", async () => {
    const body = (await pipe.transform(
      {
        agent: "abigail",
        message: "what hotel is this?",
        modality: "image",
        attachments: [{ kind: "image", mimeType: "image/png", data: "aGkh" }],
      },
      bodyMeta(CheckBody),
    )) as CheckBody;
    expect(body).toBeInstanceOf(CheckBody);
    expect(body.modality).toBe("image");
    expect(body.attachments).toEqual([{ kind: "image", mimeType: "image/png", data: "aGkh" }]);
    // an omitted modality is undefined — the service reads it as the text default
    const plain = (await pipe.transform({ agent: "abigail", message: "hi" }, bodyMeta(CheckBody))) as CheckBody;
    expect(plain.modality).toBeUndefined();
    expect(plain.attachments).toBeUndefined();
  });

  it("rejects a file turn whose fields the DTO does not declare", async () => {
    // a modality outside the five, and an attachment kind that is not a file kind
    await expect(
      pipe.transform({ agent: "abigail", message: "hi", modality: "hologram" }, bodyMeta(CheckBody)),
    ).rejects.toThrow(BadRequestException);
    await expect(
      pipe.transform(
        {
          agent: "abigail",
          message: "hi",
          modality: "image",
          attachments: [{ kind: "text", mimeType: "text/plain", data: "aGkh" }],
        },
        bodyMeta(CheckBody),
      ),
    ).rejects.toThrow(BadRequestException);
  });
});

describe("the DTOs are classes Swagger's reflection can document", () => {
  // Proof via @nestjs/swagger's own introspection: `generateSchema` runs the real
  // SchemaObjectFactory — the code path that documents a `@Body()` in the served document.
  // An interface leaves nothing at runtime; a decorated class yields properties and required.
  it("CheckBody: five properties, agent+message required, the message bound documented", () => {
    const { schema } = generateSchema(CheckBody);
    expect(Object.keys(schema.properties as Record<string, SchemaObject>).sort())
      .toEqual(["agent", "attachments", "identityKey", "message", "modality"]);
    expect(schema.required).toEqual(["agent", "message"]);
    const message = schema.properties?.message as SchemaObject;
    expect(message.type).toBe("string");
    expect(message.description).toMatch(/4000/);
    // the file-turn fields are additive and optional: modality is the five-value enum,
    // attachments is an array of the nested AttachmentDto
    const modality = schema.properties?.modality as SchemaObject;
    expect(modality.enum).toEqual(["text", "image", "pdf", "audio", "video"]);
    const attachments = schema.properties?.attachments as SchemaObject;
    expect(attachments.type).toBe("array");
    // the items $ref is read off a plain shape: SchemaObject's own `$ref` key is optional here
    expect((attachments.items as { $ref?: string }).$ref).toBe("#/components/schemas/AttachmentDto");
  });

  it("SetModeBody: the mode property carries the three-value enum", () => {
    const { schema } = generateSchema(SetModeBody);
    expect(schema.required).toEqual(["agent", "mode"]);
    const mode = schema.properties?.mode as SchemaObject;
    expect(mode.enum).toEqual(["shadow", "enforce", "disabled"]);
  });

  it("CheckResult: seven documented fields, exactly three required", () => {
    const { schema } = generateSchema(CheckResult);
    const props = schema.properties as Record<string, SchemaObject>;
    expect(Object.keys(props).sort())
      .toEqual(["action", "embedBand", "flagged", "leg", "reason", "simIn", "simOut"]);
    expect(schema.required).toEqual(["action", "leg", "flagged"]);
    // every field names its own type explicitly — the docs must not depend on the CONSUMER's
    // build emitting design:type metadata (an esbuild/oxc build does not)
    expect(props.flagged.type).toBe("boolean");
    expect(props.leg.type).toBe("string");
    expect(props.simIn.type).toBe("number");
    expect(props.embedBand.enum).toEqual(["pass", "block", "ambiguous"]);
  });
});

describe("GuardAdminController route metadata", () => {
  // Direct instantiation can't see decorators, and a controller without route metadata is a
  // silent no-route class — every endpoint 404s. So the decorator surface is pinned here.
  it("declares the routes a consumer's controllers array discovers", () => {
    expect(Reflect.getMetadata(PATH_METADATA, GuardAdminController)).toBe("internal/guard");

    // Nest stores route metadata on the handler function itself (`descriptor.value`), not the
    // `(target, key)` pair — the same lookup its own router does.
    const proto = GuardAdminController.prototype as unknown as Record<
      string,
      (...args: unknown[]) => unknown
    >;
    const route = (method: string) => ({
      path: Reflect.getMetadata(PATH_METADATA, proto[method]),
      verb: Reflect.getMetadata(METHOD_METADATA, proto[method]),
    });
    expect(route("status")).toEqual({ path: "status", verb: RequestMethod.GET });
    expect(route("mode")).toEqual({ path: "mode/:agent", verb: RequestMethod.GET });
    expect(route("setMode")).toEqual({ path: "mode", verb: RequestMethod.POST });
    expect(route("check")).toEqual({ path: "check", verb: RequestMethod.POST });
  });

  it("carries its validation pipe PER-ROUTE — on the POST handlers, never controller-wide", () => {
    const proto = GuardAdminController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
    const pipes = (method: string) => (Reflect.getMetadata(PIPES_METADATA, proto[method]) ?? []) as unknown[];
    for (const method of ["setMode", "check"]) {
      const [pipe, ...rest] = pipes(method);
      expect(rest).toEqual([]); // exactly one
      expect(pipe).toBeInstanceOf(ValidationPipe);
    }
    // reads carry none — validation is not a module-wide rule this module imposes on the consumer
    for (const method of ["status", "mode"]) expect(pipes(method)).toEqual([]);
  });
});
