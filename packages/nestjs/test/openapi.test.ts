import "reflect-metadata";
import { describe, expect, it } from "vitest";
import {
  AnchorAdminController,
  buildAsguardOpenAPIDocument,
  DriftAdminController,
  GUARD_ADMIN_CONTROLLERS,
  GuardAdminController,
  ObservabilityAdminController,
} from "../src/index";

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
