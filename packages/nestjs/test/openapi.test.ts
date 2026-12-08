import { readFileSync } from "node:fs";
import "reflect-metadata";
import { RequestMethod } from "@nestjs/common";
import { METHOD_METADATA, PATH_METADATA, ROUTE_ARGS_METADATA } from "@nestjs/common/constants";
import { describe, expect, it } from "vitest";
import {
  AnchorAdminController,
  ASGUARD_NESTJS_VERSION,
  buildAsguardOpenAPIDocument,
  DriftAdminController,
  GUARD_ADMIN_CONTROLLERS,
  GuardAdminController,
  ObservabilityAdminController,
} from "../src/index";

/** The verbs the four controllers answer with — `openapi.ts`'s own rule, re-stated for the pins. */
type Verb = "get" | "post" | "delete";

/** RequestMethod → the operation key, for the coverage walk below (GET/POST/DELETE only here). */
const VERBS: Partial<Record<number, Verb>> = {
  [RequestMethod.GET]: "get",
  [RequestMethod.POST]: "post",
  [RequestMethod.DELETE]: "delete",
};

/**
 * The document, built ONCE for the whole file — the builder is pure (it reflects the four
 * controllers' decorator metadata, no Nest application, no stores, no boot), so every
 * assertion below reads the same real reflection. Nothing here is a mock: a `$ref` is
 * followed to the schema it names, and a path's verb is the decorator's own mapping.
 */
const doc = buildAsguardOpenAPIDocument();

/** The `$ref` a request body / response object points at, as a plain string. */
function refOf(part: unknown): string {
  const content = (part as { content?: Record<string, { schema?: { $ref?: string } }> })?.content;
  return content?.["application/json"]?.schema?.$ref ?? "";
}

describe("GUARD_ADMIN_CONTROLLERS", () => {
  it("is exactly the four admin controllers, in mounting order", () => {
    expect([...GUARD_ADMIN_CONTROLLERS]).toEqual([
      GuardAdminController,
      AnchorAdminController,
      DriftAdminController,
      ObservabilityAdminController,
    ]);
  });
});

describe("buildAsguardOpenAPIDocument", () => {
  it("titles the asguard admin API and declares the four tags plus the bearer placeholder", () => {
    expect(doc.info.title).toBe("asguard admin API");
    expect(doc.tags?.map((tag) => tag.name)).toEqual(["modes", "anchors", "drift", "observability"]);
    expect(doc.components?.securitySchemes?.bearer).toMatchObject({ type: "http", scheme: "bearer" });
  });

  it("stamps info.version with the package's own version — a bump cannot desync the document", () => {
    // The package.json the build ships from, read live: `info.version` is threaded from the
    // same number (src/version.ts, re-exported at the root), so the two can only disagree by
    // failing this assertion — the version bump has to update both or the suite goes red.
    // The suite runs per-package (`npm test --workspaces`), so cwd is this package's root;
    // the name check turns a different cwd into a named failure, not a version mismatch.
    const pkg = JSON.parse(readFileSync("package.json", "utf8")) as {
      name: string;
      version: string;
    };
    expect(pkg.name).toBe("@triptip-org/asguard-nestjs");
    expect(ASGUARD_NESTJS_VERSION).toBe(pkg.version);
    expect(doc.info.version).toBe(pkg.version);
  });

  it("registers the controllers' real routes — the pinned six, each with its verb and tag", () => {
    const pinned: Array<[string, "get" | "post", string]> = [
      ["/internal/guard/status", "get", "modes"],
      ["/internal/guard/anchors", "get", "anchors"],
      ["/internal/guard/anchors/promote", "post", "anchors"],
      ["/internal/guard/drift", "get", "drift"],
      ["/internal/guard/observability/verdicts", "get", "observability"],
      ["/internal/guard/check", "post", "modes"],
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
    // POST mode answers 201 (Nest's default for a POST with no @HttpCode), and its schema
    // ref resolves to the registered ModeFlipResponse — not just a name in the schemas bag.
    const replies = doc.paths["/internal/guard/mode"]?.post?.responses as Record<string, unknown>;
    expect(Object.keys(replies)).toEqual(["201"]);
    expect(refOf(replies["201"])).toBe("#/components/schemas/ModeFlipResponse");
    // and the flip itself carries the four fields the operator page renders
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
    // Order is the decorators' call order — TypeScript applies method decorators bottom-up,
    // so a route's LAST mark is answered with FIRST. Not semantically meaningful; pinned
    // anyway, because a re-ordered document should be a deliberate diff, not a drift.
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
      ["/internal/guard/observability/verdicts", "get", [["limit", "query", false]]],
      ["/internal/guard/observability/verdicts/{id}", "get", [["id", "path", true]]],
    ];
    for (const [path, verb, params] of pinned) {
      expect(paramsOf(path, verb), `${verb} ${path}`).toEqual(params);
    }
  });

  it("types the parameters the way the routes parse them — integers for ids, the modality enum", () => {
    // A verdict id reaches the read as an integer (non-integers are refused in-process), so
    // the schema says integer even though the query string carries a string.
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
    // and every parameter carries the description the console renders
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
    ];
    for (const [path, verb] of parameterless) {
      expect(doc.paths[path]?.[verb]?.parameters, `${verb} ${path}`).toBeUndefined();
    }
  });

  it("covers every @Query/@Param argument the controllers declare — none left undocumented", () => {
    // Derived straight off Nest's argument metadata: any `@Query("name")` / `@Param("name")`
    // with an explicit name must appear in the operation's parameters. (The one unnamed
    // whole-object `@Query()` — `near`'s `{ verdictId, limit }` bag — derives no name here;
    // its two parameters are pinned explicitly above.)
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
    // the two writes: 201 — Nest's default for a POST with no @HttpCode, the mode routes' rule
    expectReplyRef("/internal/guard/anchors", "post", "201", "AnchorRowDto");
    expectReplyRef("/internal/guard/anchors/promote", "post", "201", "PromoteResult");
    // the preview's nested shapes are registered alongside it, so every $ref in the reply resolves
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
    // the feed's row schema is registered alongside the two replies that carry it
    expect(doc.components?.schemas?.["LedgerRowDto"]).toBeDefined();
  });

  it("registers the inherited reply DTOs with their parents' fields", () => {
    // generateSchema walks the prototype chain: a child DTO's schema carries the parent's
    // properties too, or the document would describe a reply missing half its keys.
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
