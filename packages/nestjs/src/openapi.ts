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
  type ParameterObject,
  type PathItemObject,
  type RequestBodyObject,
  type ResponsesObject,
  type SchemaObject,
} from "@nestjs/swagger";
import { GuardAdminController } from "./admin-controller";
import { AnchorAdminController } from "./anchor-admin-controller";
import { DriftAdminController } from "./drift-admin-controller";
import { ObservabilityAdminController } from "./observability-admin-controller";
import { ThresholdsAdminController } from "./thresholds-admin-controller";
import { ASGUARD_NESTJS_VERSION } from "./version";

/** The five operator controllers as one bundle — `@Module({ controllers: [...GUARD_ADMIN_CONTROLLERS] })`. */
export const GUARD_ADMIN_CONTROLLERS = [
  GuardAdminController,
  AnchorAdminController,
  DriftAdminController,
  ObservabilityAdminController,
  ThresholdsAdminController,
];

/** The OpenAPI operation keys a real HTTP verb maps to. */
type HttpVerb = "get" | "post" | "put" | "delete" | "patch" | "options" | "head";

/** RequestMethod → the OpenAPI operation key. `ALL` is absent: none of these controllers uses it. */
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

/** A decorator's scalar `type` → the OpenAPI primitive, as swagger's own mapper maps it. */
function scalarType(type: unknown): "string" | "number" | "boolean" | undefined {
  if (type === String) return "string";
  if (type === Number) return "number";
  if (type === Boolean) return "boolean";
  return undefined;
}

/** The schema one parameter decorator describes: explicit `schema` wins, then the scalar type. */
function parameterSchema(
  entry: { type?: unknown; isArray?: boolean; schema?: SchemaObject },
): SchemaObject | undefined {
  if (entry.schema !== undefined) return entry.schema;
  const primitive = scalarType(entry.type);
  if (primitive === undefined) return undefined;
  return entry.isArray
    ? { type: "array", items: { type: primitive } }
    : { type: primitive };
}

/** The query/path parameters a route documents, from its `@ApiQuery`/`@ApiParam` marks — the
 * same metadata a bootstrapped `SwaggerModule` reads, so the two documents cannot disagree. */
function parameters(handler: (this: never) => unknown): ParameterObject[] | undefined {
  const declared = Reflect.getMetadata(DECORATORS.API_PARAMETERS, handler) as
    | Array<{
        name: string;
        in: ParameterObject["in"];
        required?: boolean;
        description?: string;
        type?: unknown;
        isArray?: boolean;
        schema?: SchemaObject;
      }>
    | undefined;
  if (declared === undefined) {
    return undefined;
  }
  return declared.map((entry) => {
    const schema = parameterSchema(entry);
    return {
      name: entry.name,
      in: entry.in,
      // swagger's own default — the decorators here pass it explicitly, so this covers a mark that didn't
      required: entry.required ?? true,
      ...(entry.description === undefined ? {} : { description: entry.description }),
      ...(schema === undefined ? {} : { schema }),
    };
  });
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

/** The reply a route documents, as an operation's `responses`: DTO declarations get their
 * schemas registered, inline `schema` declarations pass through verbatim, and a route with
 * neither still gets its real default status code. */
function responses(
  handler: (this: never) => unknown,
  verb: HttpVerb,
  schemas: Record<string, SchemaObject>,
): ResponsesObject {
  const declared = Reflect.getMetadata(DECORATORS.API_RESPONSE, handler) as
    | Record<
        string,
        { description?: string; type?: Type<unknown>; isArray?: boolean; schema?: SchemaObject }
      >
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
    const schema = dto === undefined ? reply.schema : undefined;
    resolved[status === "default" ? String(defaultStatus(verb)) : status] = {
      description: reply.description ?? "",
      ...(dto === undefined && schema === undefined
        ? {}
        : {
            content: {
              "application/json": {
                schema:
                  dto !== undefined
                    ? reply.isArray
                      ? { type: "array", items: ref(dto) }
                      : ref(dto)
                    : schema,
              },
            },
          }),
    };
  }
  return resolved;
}

/** The request body a route reflects (`@Body() body: SetModeBody`), with the DTO's schema
 * registered. Routes with no `@Body()` get `undefined`. */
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

/** The admin surface as an OpenAPI 3 document, reflected straight off the controllers'
 * decorator metadata — the same reflection a bootstrapped `SwaggerModule` drives, minus the
 * Nest boot. */
export function buildAsguardOpenAPIDocument(): OpenAPIObject {
  const schemas: Record<string, SchemaObject> = {};
  const paths: Record<string, PathItemObject> = {};
  for (const controller of GUARD_ADMIN_CONTROLLERS) {
    const prefix = (Reflect.getMetadata(PATH_METADATA, controller) as string | undefined) ?? "";
    const controllerTags =
      (Reflect.getMetadata(DECORATORS.API_TAGS, controller) as string[] | undefined) ?? [];
    // The union type has no string-index signature; the walk only needs the prototype's own
    // method names, so the cast stays local to it.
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
      const params = parameters(handler);
      const operation: OperationObject = {
        operationId: `${controller.name}_${name}`,
        tags:
          (Reflect.getMetadata(DECORATORS.API_TAGS, handler) as string[] | undefined) ??
          controllerTags,
        responses: responses(handler, verb, schemas),
        ...(params === undefined ? {} : { parameters: params }),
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
    // the package's own version, threaded (src/version.ts) so a bump cannot desync the doc
    .setVersion(ASGUARD_NESTJS_VERSION)
    // One tag per controller — the five operators' surfaces, and nothing else.
    .addTag("modes", "Agent modes: read them, flip them, and run one turn through the cascade.")
    .addTag("anchors", "The anchor corpus: read it, add rows, promote verdicts, sweep packs.")
    .addTag("drift", "The drift ledger: who is accumulating toward a block, and who is under one.")
    .addTag("observability", "The pg verdict ledger: the feed, one record, and the bucket counts.")
    .addTag(
      "thresholds",
      "The judge bands: read what an agent's judge is banding on, pin new bands, or revert them.",
    )
    // The placeholder: asguard ships no auth — the consumer swaps this for their own scheme.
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
