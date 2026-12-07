import { RequestMethod, Type } from "@nestjs/common";
import {
  METHOD_METADATA,
  PARAMTYPES_METADATA,
  PATH_METADATA,
  ROUTE_ARGS_METADATA,
} from "@nestjs/common/constants";
import { RouteParamtypes } from "@nestjs/common/enums/route-paramtypes.enum";
import {
  DECORATORS,
  DocumentBuilder,
  generateSchema,
  getSchemaPath,
  type OpenAPIObject,
  type OperationObject,
  type PathItemObject,
  type RequestBodyObject,
  type ResponsesObject,
  type SchemaObject,
} from "@nestjs/swagger";
import { GuardAdminController } from "./admin-controller";
import { AnchorAdminController } from "./anchor-admin-controller";
import { DriftAdminController } from "./drift-admin-controller";
import { ObservabilityAdminController } from "./observability-admin-controller";

/**
 * The four operator controllers as ONE bundle — the thing a consumer mounts. `AsguardModule`
 * itself never registers them (a `forRoot`/`forRootAsync` boot ships zero routes), so the
 * consumer adds these to THEIR module's `controllers` array, behind THEIR auth:
 *
 * ```ts
 * @Module({ controllers: [...GUARD_ADMIN_CONTROLLERS] })
 * ```
 */
export const GUARD_ADMIN_CONTROLLERS = [
  GuardAdminController,
  AnchorAdminController,
  DriftAdminController,
  ObservabilityAdminController,
];

/** The OpenAPI operation keys a real HTTP verb maps to. */
type HttpVerb = "get" | "post" | "put" | "delete" | "patch" | "options" | "head";

/**
 * RequestMethod → the OpenAPI operation key. `ALL` is deliberately absent — it expands to one
 * operation per verb in a real document, and none of these four controllers uses it.
 */
const HTTP_VERBS: Partial<Record<number, HttpVerb>> = {
  [RequestMethod.GET]: "get",
  [RequestMethod.POST]: "post",
  [RequestMethod.PUT]: "put",
  [RequestMethod.DELETE]: "delete",
  [RequestMethod.PATCH]: "patch",
  [RequestMethod.OPTIONS]: "options",
  [RequestMethod.HEAD]: "head",
};

/** Nest's own default per verb (`api-response.explorer`'s rule): a POST answers 201, the rest 200. */
function defaultStatus(verb: HttpVerb): number {
  return verb === "post" ? 201 : 200;
}

/** `"internal/guard/anchors" + "promote"` → `internal/guard/anchors/promote`, `:id` → `{id}`. */
function routePath(prefix: string, subpath: string): string {
  const joined = [prefix, subpath]
    .map((part) => part?.replace(/^\/+|\/+$/g, "") ?? "")
    .filter((part) => part !== "")
    .join("/");
  return `/${joined}`.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
}

/** The `$ref` a schema carries for a registered DTO — OpenAPI's own pointer form. */
function ref(dto: Type<unknown>): { $ref: string } {
  return { $ref: getSchemaPath(dto.name) };
}

/**
 * The reply a route documents, as an OpenAPI operation's `responses`. Explicit declarations
 * (`@ApiCreatedResponse({ type: ModeFlipResponse })`) are read with their DTO schemas pulled
 * in and registered alongside; a route with none still gets its real default status code, so
 * no operation answers with an empty response bag.
 */
function responses(
  handler: (this: never) => unknown,
  verb: HttpVerb,
  schemas: Record<string, SchemaObject>,
): ResponsesObject {
  const declared = Reflect.getMetadata(DECORATORS.API_RESPONSE, handler) as
    | Record<string, { description?: string; type?: Type<unknown>; isArray?: boolean }>
    | undefined;
  if (declared === undefined) {
    return { [defaultStatus(verb)]: { description: "" } };
  }
  const resolved: ResponsesObject = {};
  for (const [status, reply] of Object.entries(declared)) {
    const dto = typeof reply.type === "function" ? reply.type : undefined;
    if (dto !== undefined) {
      Object.assign(schemas, generateSchema(dto).schemas);
    }
    resolved[status === "default" ? String(defaultStatus(verb)) : status] = {
      description: reply.description ?? "",
      ...(dto === undefined
        ? {}
        : {
            content: {
              "application/json": {
                schema: reply.isArray
                  ? { type: "array", items: ref(dto) }
                  : ref(dto),
              },
            },
          }),
    };
  }
  return resolved;
}

/**
 * The request body a route reflects (`@Body() body: SetModeBody`), as an OpenAPI operation's
 * `requestBody` — the DTO's schema generated and registered alongside. Routes with no
 * `@Body()` get `undefined`, which just means the operation carries no `requestBody` key.
 */
function requestBody(
  controller: Type<unknown>,
  name: string,
  handler: (this: never) => unknown,
  schemas: Record<string, SchemaObject>,
): RequestBodyObject | undefined {
  const args = Reflect.getMetadata(ROUTE_ARGS_METADATA, controller, name) as
    | Record<string, { index: number }>
    | undefined;
  const bodyKey = Object.keys(args ?? {}).find((key) =>
    key.startsWith(`${RouteParamtypes.BODY}:`),
  );
  if (bodyKey === undefined) {
    return undefined;
  }
  const paramtypes = (Reflect.getMetadata(
    PARAMTYPES_METADATA,
    controller.prototype,
    name,
  ) as Type<unknown>[] | undefined) ?? [];
  const dto = paramtypes[args?.[bodyKey]?.index ?? -1];
  if (typeof dto !== "function") {
    return undefined;
  }
  Object.assign(schemas, generateSchema(dto).schemas);
  return {
    required: true,
    content: { "application/json": { schema: ref(dto) } },
  };
}

/**
 * The asguard admin surface as an OpenAPI 3 document — no running Nest application required.
 * Everything is reflected straight off `GUARD_ADMIN_CONTROLLERS`' decorator metadata: the
 * route paths and verbs from Nest's own `@Controller`/`@Get`/`@Post`/`@Delete` marks, the
 * tag from each controller's `@ApiTags`, the request bodies and declared replies from the
 * routes' argument and response metadata, and every DTO schema through `@nestjs/swagger`'s
 * public `generateSchema` (the same reflection a bootstrapped `SwaggerModule` would drive,
 * minus the boot). The consumer owns the rest: serve it at their own path, replace the
 * bearer placeholder with their real auth, and mount the controllers it documents.
 */
export function buildAsguardOpenAPIDocument(): OpenAPIObject {
  const schemas: Record<string, SchemaObject> = {};
  const paths: Record<string, PathItemObject> = {};
  for (const controller of GUARD_ADMIN_CONTROLLERS) {
    const prefix = (Reflect.getMetadata(PATH_METADATA, controller) as string | undefined) ?? "";
    const controllerTags =
      (Reflect.getMetadata(DECORATORS.API_TAGS, controller) as string[] | undefined) ?? [];
    // The controllers' union type has no string-index signature; the walk only needs the
    // prototype's own method names, so the cast stays local to it (`as unknown as` — the
    // intentional-conversion form — since the class type carries no index signature).
    const proto = controller.prototype as unknown as Record<
      string,
      ((this: never) => unknown) | undefined
    >;
    for (const name of Object.getOwnPropertyNames(controller.prototype)) {
      const handler = proto[name];
      if (handler === undefined) {
        continue;
      }
      const verb = HTTP_VERBS[Reflect.getMetadata(METHOD_METADATA, handler) as number];
      if (verb === undefined) {
        continue; // constructor, private helpers — nothing here is a route
      }
      const body = requestBody(controller, name, handler, schemas);
      const operation: OperationObject = {
        operationId: `${controller.name}_${name}`,
        tags:
          (Reflect.getMetadata(DECORATORS.API_TAGS, handler) as string[] | undefined) ??
          controllerTags,
        responses: responses(handler, verb, schemas),
        ...(body === undefined ? {} : { requestBody: body }),
      };
      const path = routePath(
        prefix,
        (Reflect.getMetadata(PATH_METADATA, handler) as string | undefined) ?? "",
      );
      (paths[path] ??= {})[verb] = operation;
    }
  }
  const base = new DocumentBuilder()
    .setTitle("asguard admin API")
    .setVersion("0.1.0")
    // One tag per controller — the four operators' surfaces, and nothing else.
    .addTag("modes", "Agent modes: read them, flip them, and run one turn through the cascade.")
    .addTag("anchors", "The anchor corpus: read it, add rows, promote verdicts, sweep packs.")
    .addTag("drift", "The drift ledger: who is accumulating toward a block, and who is under one.")
    .addTag("observability", "The pg verdict ledger: the feed, one record, and the bucket counts.")
    // The placeholder. asguard ships no auth — the consumer replaces this scheme (and adds
    // the matching requirement) with whatever guards their internal routes.
    .addBearerAuth()
    .build();
  return {
    ...base,
    paths,
    components: {
      ...base.components,
      schemas: { ...base.components?.schemas, ...schemas },
    },
  };
}
