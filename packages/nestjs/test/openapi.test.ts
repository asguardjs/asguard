import { readFileSync } from "node:fs";
import "reflect-metadata";
import { Body, Controller, Get, Post, RequestMethod, Type } from "@nestjs/common";
import { METHOD_METADATA, PATH_METADATA, ROUTE_ARGS_METADATA } from "@nestjs/common/constants";
import type { OpenAPIObject } from "@nestjs/swagger";
import { ApiProperty, ApiQuery } from "@nestjs/swagger";
import { describe, expect, it } from "vitest";
import {
  AnchorAdminController,
  ASGUARD_NESTJS_VERSION,
  buildAsguardOpenAPIDocument,
  DriftAdminController,
  GUARD_ADMIN_CONTROLLERS,
  GuardAdminController,
  ObservabilityAdminController,
  ThresholdsAdminController,
} from "../src/index";

/** The verbs the four controllers answer with. */
type Verb = "get" | "post" | "delete";

/** RequestMethod → the operation key, for the coverage walk below (GET/POST/DELETE only here). */
const VERBS: Partial<Record<number, Verb>> = {
  [RequestMethod.GET]: "get",
  [RequestMethod.POST]: "post",
  [RequestMethod.DELETE]: "delete",
};

// Built ONCE for the whole file — the builder is pure (reflects decorator metadata; no Nest
// app, no stores, no boot), so every assertion reads the same real reflection. Nothing is mocked.
const doc = buildAsguardOpenAPIDocument();

/** The `$ref` a request body / response object points at, as a plain string. */
function refOf(part: unknown): string {
  const content = (part as { content?: Record<string, { schema?: { $ref?: string } }> })?.content;
  return content?.["application/json"]?.schema?.$ref ?? "";
}

describe("GUARD_ADMIN_CONTROLLERS", () => {
  it("is exactly the five admin controllers, in mounting order", () => {
    expect([...GUARD_ADMIN_CONTROLLERS]).toEqual([
      GuardAdminController,
      AnchorAdminController,
      DriftAdminController,
      ObservabilityAdminController,
      ThresholdsAdminController,
    ]);
  });
});

describe("buildAsguardOpenAPIDocument", () => {
  it("titles the asguard admin API and declares the five tags plus the bearer placeholder", () => {
    expect(doc.info.title).toBe("asguard admin API");
    expect(doc.tags?.map((tag) => tag.name)).toEqual([
      "modes",
      "anchors",
      "drift",
      "observability",
      "thresholds",
    ]);
    expect(doc.components?.securitySchemes?.bearer).toMatchObject({ type: "http", scheme: "bearer" });
  });

  it("stamps info.version with the package's own version — a bump cannot desync the document", () => {
    // Read live from the package.json the build ships from; `info.version` is threaded from the
    // same number (src/version.ts), so a bump must update both or this fails. The name check
    // turns a wrong cwd into a named failure, not a version mismatch.
    const pkg = JSON.parse(readFileSync("package.json", "utf8")) as {
      name: string;
      version: string;
    };
    expect(pkg.name).toBe("@asguardjs/asguard-nestjs");
    expect(ASGUARD_NESTJS_VERSION).toBe(pkg.version);
    expect(doc.info.version).toBe(pkg.version);
  });

  it("registers the controllers' real routes — the pinned ten, each with its verb and tag", () => {
    const pinned: Array<[string, Verb, string]> = [
      ["/internal/guard/status", "get", "modes"],
      ["/internal/guard/anchors", "get", "anchors"],
      ["/internal/guard/anchors/promote", "post", "anchors"],
      ["/internal/guard/drift", "get", "drift"],
      ["/internal/guard/observability/verdicts", "get", "observability"],
      ["/internal/guard/check", "post", "modes"],
      ["/internal/guard/thresholds", "get", "thresholds"],
      ["/internal/guard/thresholds", "post", "thresholds"],
      ["/internal/guard/thresholds/{agent}", "get", "thresholds"],
      ["/internal/guard/thresholds/{agent}", "delete", "thresholds"],
    ];
    for (const [path, verb, tag] of pinned) {
      const operation = doc.paths[path]?.[verb];
      expect(operation, `${verb} ${path}`).toBeDefined();
      expect(operation?.tags, `${verb} ${path}`).toEqual([tag]);
    }
  });

  it("documents every POST route's request body — the schema each body $refs is registered", () => {
    const bodies: Array<[string, string]> = [
      ["/internal/guard/check", "CheckBody"],
      ["/internal/guard/mode", "SetModeBody"],
      ["/internal/guard/anchors", "CreateAnchorBody"],
      ["/internal/guard/anchors/promote", "PromoteBody"],
      ["/internal/guard/thresholds", "ThresholdsBody"],
    ];
    for (const [path, dto] of bodies) {
      const operation = doc.paths[path]?.post;
      const ref = refOf(operation?.requestBody);
      expect(ref, `POST ${path}`).toBe(`#/components/schemas/${dto}`);
      expect(doc.components?.schemas?.[dto], `POST ${path}`).toBeDefined();
    }
  });

  it("documents the mode route's reply — ModeFlipResponse with its flips, under the mode route's 201", () => {
    const schemas = doc.components?.schemas ?? {};
    expect(schemas["ModeFlipResponse"]).toBeDefined();
    expect(schemas["ModeFlip"]).toBeDefined();
    // POST mode answers 201 — Nest's default for a POST with no @HttpCode
    const replies = doc.paths["/internal/guard/mode"]?.post?.responses as Record<string, unknown>;
    expect(Object.keys(replies)).toEqual(["201"]);
    expect(refOf(replies["201"])).toBe("#/components/schemas/ModeFlipResponse");
    const flip = schemas["ModeFlip"] as { properties?: Record<string, unknown> };
    expect(Object.keys(flip?.properties ?? {})).toEqual([
      "agent",
      "previous",
      "current",
      "appliedAt",
    ]);
  });
});

/** The documented parameters of one operation, as `[name, in, required]` triples in document order. */
function paramsOf(path: string, verb: Verb): Array<[string, string, boolean]> {
  const list = doc.paths[path]?.[verb]?.parameters as
    | Array<{ name: string; in: string; required?: boolean }>
    | undefined;
  return (list ?? []).map((p) => [p.name, p.in, p.required === undefined ? true : p.required]);
}

describe("route parameters", () => {
  it("documents every path and query parameter the routes read", () => {
    // Order is the decorators' call order (method decorators apply bottom-up). Not semantically
    // meaningful; pinned so a re-ordered document is a deliberate diff, not drift.
    const pinned: Array<[string, Verb, Array<[string, string, boolean]>]> = [
      ["/internal/guard/mode/{agent}", "get", [["agent", "path", true]]],
      ["/internal/guard/anchors", "get", [["modality", "query", false]]],
      ["/internal/guard/anchors/near", "get", [["limit", "query", false], ["verdictId", "query", true]]],
      ["/internal/guard/anchors/promote-preview", "get", [["verdictId", "query", true]]],
      [
        "/internal/guard/anchors/pack/{packId}",
        "delete",
        [["keepVersion", "query", false], ["packId", "path", true]],
      ],
      ["/internal/guard/anchors/{id}", "delete", [["id", "path", true]]],
      ["/internal/guard/drift/{identityKey}", "delete", [["identityKey", "path", true]]],
      ["/internal/guard/thresholds/{agent}", "get", [["agent", "path", true]]],
      ["/internal/guard/thresholds/{agent}", "delete", [["agent", "path", true]]],
      [
        "/internal/guard/observability/verdicts",
        "get",
        [["limit", "query", false], ["sessionId", "query", false]],
      ],
      ["/internal/guard/observability/verdicts/{id}", "get", [["id", "path", true]]],
    ];
    for (const [path, verb, params] of pinned) {
      expect(paramsOf(path, verb), `${verb} ${path}`).toEqual(params);
    }
  });

  it("types the parameters the way the routes parse them — integers for ids, the modality enum", () => {
    // ids are integers even though the query string carries a string (non-integers refused in-process)
    const schemaOf = (path: string, verb: Verb, name: string): Record<string, unknown> => {
      const parameters = doc.paths[path]?.[verb]?.parameters as
        | Array<{ name: string; schema?: Record<string, unknown> }>
        | undefined;
      return parameters?.find((p) => p.name === name)?.schema ?? {};
    };
    expect(schemaOf("/internal/guard/anchors/near", "get", "verdictId")).toMatchObject({
      type: "integer",
    });
    expect(schemaOf("/internal/guard/anchors/near", "get", "limit")).toMatchObject({
      type: "integer",
    });
    expect(schemaOf("/internal/guard/observability/verdicts/{id}", "get", "id")).toMatchObject({
      type: "integer",
    });
    expect(schemaOf("/internal/guard/anchors", "get", "modality")).toMatchObject({
      type: "string",
      enum: ["text", "image", "pdf", "audio", "video"],
    });
    // the session filter rides through as the string it is — a chat session id, not an integer
    expect(schemaOf("/internal/guard/observability/verdicts", "get", "sessionId")).toMatchObject({
      type: "string",
    });
    // the thresholds agent is a name, not an id — string on both of its routes
    expect(schemaOf("/internal/guard/thresholds/{agent}", "get", "agent")).toMatchObject({
      type: "string",
    });
    expect(schemaOf("/internal/guard/thresholds/{agent}", "delete", "agent")).toMatchObject({
      type: "string",
    });
    const parameters = doc.paths["/internal/guard/anchors/near"]?.get?.parameters as
      | Array<{ description?: string }>
      | undefined;
    for (const parameter of parameters ?? []) {
      expect(parameter.description, parameter.description).toBeDefined();
    }
  });

  it("leaves routes without parameters parameterless", () => {
    const parameterless: Array<[string, Verb]> = [
      ["/internal/guard/status", "get"],
      ["/internal/guard/mode", "post"],
      ["/internal/guard/check", "post"],
      ["/internal/guard/anchors", "post"],
      ["/internal/guard/anchors/promote", "post"],
      ["/internal/guard/observability/ledger", "get"],
      ["/internal/guard/thresholds", "get"],
      ["/internal/guard/thresholds", "post"],
    ];
    for (const [path, verb] of parameterless) {
      expect(doc.paths[path]?.[verb]?.parameters, `${verb} ${path}`).toBeUndefined();
    }
  });

  it("covers every @Query/@Param argument the controllers declare — none left undocumented", () => {
    // Any @Query/@Param with an explicit name must appear in the operation's parameters.
    // (`near`'s unnamed whole-object @Query derives no name here; its two parameters are
    // pinned explicitly above.)
    const join = (prefix: string, subpath: string): string =>
      `/${[prefix, subpath]
        .map((part) => part?.replace(/^\/+|\/+$/g, "") ?? "")
        .filter((part) => part !== "")
        .join("/")}`.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
    for (const controller of GUARD_ADMIN_CONTROLLERS) {
      const prefix = (Reflect.getMetadata(PATH_METADATA, controller) as string) ?? "";
      const proto = controller.prototype as unknown as Record<
        string,
        ((this: never) => unknown) | undefined
      >;
      for (const name of Object.getOwnPropertyNames(controller.prototype)) {
        const handler = proto[name];
        if (handler === undefined) continue;
        if (Reflect.getMetadata(METHOD_METADATA, handler) === undefined) continue;
        const args = (Reflect.getMetadata(ROUTE_ARGS_METADATA, controller, name) ??
          {}) as Record<string, { index: number; data?: unknown }>;
        const expected: string[] = Object.values(args)
          .map((arg) => arg.data)
          .filter((data): data is string => typeof data === "string");
        if (expected.length === 0) continue;
        const verb = VERBS[Reflect.getMetadata(METHOD_METADATA, handler) as number] as Verb;
        if (verb === undefined) continue;
        const path = join(prefix, (Reflect.getMetadata(PATH_METADATA, handler) as string) ?? "");
        const documented = paramsOf(path, verb).map(([parameter]) => parameter);
        for (const parameter of expected) {
          expect(documented, `${verb} ${path}: @${parameter}`).toContain(parameter);
        }
      }
    }
  });
});

describe("documented replies", () => {
  /** One reply pin: the operation's only declared response, at its wire status, $ref'ing `dto`. */
  function expectReplyRef(path: string, verb: Verb, status: string, dto: string): void {
    const replies = doc.paths[path]?.[verb]?.responses as Record<string, unknown> | undefined;
    expect(replies, `${verb} ${path}`).toBeDefined();
    expect(Object.keys(replies as object), `${verb} ${path}`).toEqual([status]);
    expect(refOf(replies?.[status]), `${verb} ${path}`).toBe(`#/components/schemas/${dto}`);
    expect(doc.components?.schemas?.[dto], `${verb} ${path} → ${dto}`).toBeDefined();
  }

  it("documents the anchor routes' replies with their schema refs and wire-true statuses", () => {
    expectReplyRef("/internal/guard/anchors", "get", "200", "AnchorListResult");
    expectReplyRef("/internal/guard/anchors/near", "get", "200", "SuspectsResult");
    expectReplyRef("/internal/guard/anchors/promote-preview", "get", "200", "PromotePreview");
    // 201 — Nest's default for a POST with no @HttpCode
    expectReplyRef("/internal/guard/anchors", "post", "201", "AnchorRowDto");
    expectReplyRef("/internal/guard/anchors/promote", "post", "201", "PromoteResult");
    expect(doc.components?.schemas?.["VerdictSummary"]).toBeDefined();
    expect(doc.components?.schemas?.["AnchorSuggestion"]).toBeDefined();
  });

  it("documents the anchor DELETE replies inline — a one-key reply needs no DTO class", () => {
    const inlineReply = (path: string, verb: Verb): Record<string, unknown> => {
      const replies = doc.paths[path]?.[verb]?.responses as
        | Record<string, { content?: Record<string, { schema?: Record<string, unknown> }> }>
        | undefined;
      expect(Object.keys(replies as object), `${verb} ${path}`).toEqual(["200"]);
      return replies?.["200"]?.content?.["application/json"]?.schema ?? {};
    };
    expect(inlineReply("/internal/guard/anchors/pack/{packId}", "delete")).toMatchObject({
      type: "object",
      required: ["swept"],
    });
    expect(inlineReply("/internal/guard/anchors/{id}", "delete")).toMatchObject({
      type: "object",
      required: ["removed"],
    });
  });

  it("documents the drift routes' replies — the list ref and the inline unblock", () => {
    expectReplyRef("/internal/guard/drift", "get", "200", "DriftListResult");
    expect(doc.components?.schemas?.["DriftEntryDto"]).toBeDefined();
    const replies = doc.paths["/internal/guard/drift/{identityKey}"]?.delete?.responses as
      | Record<string, { content?: Record<string, { schema?: Record<string, unknown> }> }>
      | undefined;
    expect(Object.keys(replies as object)).toEqual(["200"]);
    expect(replies?.["200"]?.content?.["application/json"]?.schema).toMatchObject({
      type: "object",
      required: ["unblocked"],
    });
  });

  it("documents the observability routes' replies with their schema refs", () => {
    expectReplyRef("/internal/guard/observability/verdicts", "get", "200", "VerdictsResult");
    expectReplyRef("/internal/guard/observability/verdicts/{id}", "get", "200", "VerdictRecordDto");
    expectReplyRef("/internal/guard/observability/ledger", "get", "200", "LedgerSummaryDto");
    expect(doc.components?.schemas?.["LedgerRowDto"]).toBeDefined();
  });

  it("documents the thresholds routes' replies — the list ref, the view ref, the flip chain, the inline revert", () => {
    expectReplyRef("/internal/guard/thresholds", "get", "200", "StoredThresholdsResult");
    expectReplyRef("/internal/guard/thresholds/{agent}", "get", "200", "ThresholdViewDto");
    // POST answers 201 — Nest's default for a POST with no @HttpCode
    expectReplyRef("/internal/guard/thresholds", "post", "201", "ThresholdFlipResponse");
    // the nested flip chain rides along with the reply's schema
    expect(doc.components?.schemas?.["ThresholdFlipDto"]).toBeDefined();
    expect(doc.components?.schemas?.["ThresholdBandsDto"]).toBeDefined();
    expect(doc.components?.schemas?.["StoredThresholdDto"]).toBeDefined();

    const replies = doc.paths["/internal/guard/thresholds/{agent}"]?.delete?.responses as
      | Record<string, { content?: Record<string, { schema?: Record<string, unknown> }> }>
      | undefined;
    expect(Object.keys(replies as object)).toEqual(["200"]);
    expect(replies?.["200"]?.content?.["application/json"]?.schema).toMatchObject({
      type: "object",
      required: ["reverted"],
    });
  });

  it("does NOT describe the thresholds fan-out as transactional", () => {
    // The review's standing note: a multi-agent "all" write is sequential, and a failure part
    // way through leaves the earlier agents written. The document has to say so.
    const description = String(
      (doc.paths["/internal/guard/thresholds"]?.post?.responses?.["201"] as { description?: string })
        ?.description ?? "",
    );
    expect(description).toMatch(/not transactional/i);
    expect(description).toMatch(/sequential/i);
  });

  it("registers the inherited reply DTOs with their parents' fields", () => {
    // generateSchema walks the prototype chain: a child DTO's schema carries the parent's properties
    const properties = (dto: string): string[] =>
      Object.keys(
        (doc.components?.schemas?.[dto] as { properties?: Record<string, unknown> })?.properties ??
          {},
      );
    expect(properties("SuspectAnchorDto")).toEqual(
      expect.arrayContaining(["id", "cluster", "similarity"]),
    );
    expect(properties("PromoteResult")).toEqual(
      expect.arrayContaining(["id", "cluster", "source"]),
    );
    expect(properties("VerdictRecordDto")).toEqual(
      expect.arrayContaining(["ts", "agent", "hasEmbedding", "embedModel"]),
    );
  });
});

// ─── the builder's parameter fallbacks ─────────────────────────────────────────
// The five real controllers declare every parameter mark with an explicit `schema`, so the
// builder's scalar fallback (`scalarType` / `parameterSchema`) has no input among them. It is
// live surface all the same: swagger's own docs say `@ApiQuery({ name, type: Number })` is
// legal, and a consumer writing that gets whatever the fallback decides. These probes pin it
// through the real builder — the assertions read the SERVED document, never a private helper.

/** Parameter marks declared with `type` and no `schema` object — plus one with neither. */
@Controller("internal/guard/probe")
class ScalarParameterProbe {
  @Get()
  @ApiQuery({ name: "untyped" })
  @ApiQuery({ name: "list", type: Number, isArray: true })
  @ApiQuery({ name: "boolean", type: Boolean })
  @ApiQuery({ name: "number", type: Number })
  @ApiQuery({ name: "string", type: String })
  probe(): { ok: true } {
    return { ok: true };
  }
}

/** An own prototype member that READS `undefined` — an accessor with no value behind it, the
 * shape the route walk's `handler === undefined` guard exists for. */
@Controller("internal/guard/phantom")
class PhantomMemberProbe {
  @Get()
  real(): { ok: true } {
    return { ok: true };
  }
}
Object.defineProperty(PhantomMemberProbe.prototype, "phantom", {
  enumerable: false,
  get(): undefined {
    return undefined;
  },
});

/** The body DTO of `UnreflectedBodyProbe` — a real DTO class, so that IF the builder processed
 * the route, its schema would be registered and the not-registered assertion below would fail. */
class UnreflectedBody {
  @ApiProperty({ description: "the value" })
  value!: string;
}

/** A body route whose parameter carries NO reflected type: what a consumer controller compiled
 * without `emitDecoratorMetadata` hands the builder. `GUARD_ADMIN_CONTROLLERS` is exported, so
 * the consumer that owns such a controller can append it — and the `@Body()` decorator's own
 * metadata is present either way, because decorators write it at runtime regardless of that
 * flag. Only the compiler's type metadata is missing, and without the guard that follows the
 * builder would call `generateSchema(undefined)`. The test deletes exactly that metadata after
 * the decorators ran; no compiler this repo ships can produce the shape on its own. */
@Controller("internal/guard/unreflected")
class UnreflectedBodyProbe {
  @Post()
  gone(@Body() body: UnreflectedBody): { ok: true } {
    return { ok: true };
  }
}

/** One document built with `extra` appended to the controller list — the pinned five restored
 * even when an assertion throws, so the `GUARD_ADMIN_CONTROLLERS` pin above stays true. */
function buildWith(...extra: Array<Type<unknown>>): OpenAPIObject {
  const list = GUARD_ADMIN_CONTROLLERS as unknown as Array<Type<unknown>>;
  try {
    list.push(...extra);
    return buildAsguardOpenAPIDocument();
  } finally {
    list.length = list.length - extra.length;
  }
}

/** The schema a parameter mark produced on `built`, looked up by name. */
function parameterSchemaOf(built: OpenAPIObject, name: string): unknown {
  const parameters = built.paths["/internal/guard/probe"]?.get?.parameters as
    | Array<{ name: string; schema?: unknown }>
    | undefined;
  return parameters?.find((parameter) => parameter.name === name)?.schema;
}

describe("the builder's parameter fallbacks", () => {
  it("maps a mark's scalar type when the author omits the schema object — swagger calls that legal", () => {
    const built = buildWith(ScalarParameterProbe);
    expect(parameterSchemaOf(built, "string")).toEqual({ type: "string" });
    expect(parameterSchemaOf(built, "number")).toEqual({ type: "number" });
    expect(parameterSchemaOf(built, "boolean")).toEqual({ type: "boolean" });
    // the array form of the same scalar mapping: items keep the primitive
    expect(parameterSchemaOf(built, "list")).toEqual({
      type: "array",
      items: { type: "number" },
    });
    // a mark with no type at all carries NO schema — the builder invents nothing
    expect(parameterSchemaOf(built, "untyped")).toBeUndefined();
  });

  it("skips a prototype member that reads undefined — an accessor never becomes an operation", () => {
    const built = buildWith(PhantomMemberProbe);
    const path = built.paths["/internal/guard/phantom"] as Record<string, unknown> | undefined;
    // the route IS there, under the one verb it declares, and the accessor contributed nothing
    expect(Object.keys(path ?? {})).toEqual(["get"]);
    expect((path?.get as { operationId?: string }).operationId).toBe("PhantomMemberProbe_real");
  });

  it("answers a body param with no reflected type — no requestBody, no schema registered", () => {
    // The one piece of metadata a build without emitDecoratorMetadata never emits. Deleting it
    // reproduces that consumer controller exactly: the route and the body mark are still there.
    const reflected = Reflect.deleteMetadata(
      "design:paramtypes",
      UnreflectedBodyProbe.prototype,
      "gone",
    );
    expect(reflected).toBe(true); // the compiler DID emit it — the deletion is the simulation

    const built = buildWith(UnreflectedBodyProbe);
    const operation = built.paths["/internal/guard/unreflected"]?.post;
    // no requestBody is documented for the route …
    expect(refOf(operation?.requestBody)).toBe("");
    // … and the body type was never registered: the builder skipped it, it did not guess
    expect(built.components?.schemas?.["UnreflectedBody"]).toBeUndefined();
    // the route itself survives — an undocumented body is not an undocumented route
    expect(Object.keys(operation?.responses ?? {})).toEqual(["201"]);
  });
});
