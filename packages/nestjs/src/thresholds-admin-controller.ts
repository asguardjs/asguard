import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  UsePipes,
  ValidationPipe,
} from "@nestjs/common";
import { ApiCreatedResponse, ApiOkResponse, ApiParam, ApiTags } from "@nestjs/swagger";
// From the umbrella, not core — same rule as service.ts: the emitted .d.ts must reference
// only this package's declared dependencies.
import type { StoredBands } from "@asguardjs/asguard";
import {
  StoredThresholdDto,
  StoredThresholdsResult,
  ThresholdBandsDto,
  ThresholdFlipDto,
  ThresholdFlipResponse,
  ThresholdsBody,
  ThresholdViewDto,
} from "./admin-dto";
import {
  TopicGuardService,
  type StoredThreshold,
  type ThresholdFlip,
  type ThresholdView,
} from "./service";

/** Per-route, never `useGlobalPipes`: the host's global pipe is the host's. Identical to
 * `admin-controller.ts`'s pipe. */
const BODY_PIPE = new ValidationPipe({
  whitelist: true, // strip what no DTO property asked for — the response-shape rule, on the way in
  forbidNonWhitelisted: true, // and reject rather than silently drop: a typo'd field is a bug
  transform: true, // the handler sees the DTO class instance, not a bare body object
});

/** The judge-bands operator surface: what each agent's judge is banding on, the pin that changes
 * it, and the un-pin that reverts it. A class of its own, SEPARATE from `GuardAdminController`,
 * and NOT registered by `AsguardModule` — the module has no `controllers` key, ever (the same
 * consumer-mounted posture as drift/anchors/observability) — so an install that never adds this
 * class to its own module's `controllers` array gains no write routes on upgrade. The consumer
 * mounts it behind their own auth: asguard ships no auth.
 *
 * Its one rule over the service is the inverted pair: `llmAllow > llmBlock` is checked HERE, as
 * the framework's 400, because class-validator has no built-in cross-field comparison. The
 * registry rule (a configured agent only, `"all"` fans the registry) and the no-store rule (a
 * write that would not persist throws rather than pretending to succeed) both stay in the
 * service, and this controller passes them through untouched — the reads are open either way,
 * so an override whose agent left the registry stays visible. */
@Controller("internal/guard/thresholds")
@ApiTags("thresholds")
export class ThresholdsAdminController {
  constructor(private readonly guard: TopicGuardService) {}

  /** Every pinned row — the orphan-discovery read: registry-blind, so an override whose agent
   * left the registry stays listed rather than silently staying in force. */
  @Get()
  @ApiOkResponse({
    description: "One row per pinned agent, in the store's order (the port promises none). "
      + "Registry-blind on purpose: an override whose agent left the registry stays listed. "
      + "`updatedAt` is present only where the store tracks a write time (pg).",
    type: StoredThresholdsResult,
  })
  async list(): Promise<StoredThresholdsResult> {
    return { thresholds: (await this.guard.storedThresholds()).map(toStoredDto) };
  }

  /** The pair an agent's judge is actually banding on, and the layer that supplied it. Open —
   * no registry check, exactly like `GET mode/:agent` — because an unknown agent's honest answer
   * is the composed config's pair. */
  @Get(":agent")
  @ApiParam({
    name: "agent",
    description: "The agent whose bands to read — a registry name, or any other: the read is "
      + "open, and an unknown agent's honest answer is the config's pair at source \"default\".",
    schema: { type: "string" },
  })
  @ApiOkResponse({
    description: "The effective pair plus the layer that supplied it: \"stored\" (a row pinned "
      + "through POST), \"constructor\" (a thresholdsByAgent entry carrying llmAllow), or "
      + "\"default\" (the composed config's globals).",
    type: ThresholdViewDto,
  })
  async view(@Param("agent") agent: string): Promise<ThresholdViewDto> {
    return toViewDto(await this.guard.thresholds(agent));
  }

  /** Pin one agent's judge bands — or every configured one, with `"all"` — durably, and drop the
   * cascade's cached pair for each agent written, so the very next `check()` bands on the new
   * pair. */
  @Post()
  @UsePipes(BODY_PIPE)
  // Declared, not inferred: this package builds its OpenAPI document by reflection, without the
  // CLI plugin that would read the reply type off the signature. POST with no @HttpCode is 201.
  @ApiCreatedResponse({
    description: "One flip per written agent, in the order they were written — each with that "
      + "agent's own previous pair. A concrete `agent` writes one; `\"all\"` fans out over every "
      + "configured one SEQUENTIALLY and NOT transactionally: a failure part-way through leaves "
      + "the earlier agents written, and the entries present here are exactly the ones that "
      + "happened. The pair itself is validated once for the whole fan-out BEFORE any write, so "
      + "a refused body writes nothing at all.",
    type: ThresholdFlipResponse,
  })
  async set(@Body() body: ThresholdsBody): Promise<ThresholdFlipResponse> {
    // The one rule this controller owns: class-validator has no built-in cross-field comparison,
    // so the bands' single relation is checked here — after the pipe's per-field rules, before
    // the service is called. The service refuses it too, but as a thrown Error the wire would
    // render as a 500; a bad body is a bad REQUEST, so it fails here at 400.
    if (!(body.llmAllow > body.llmBlock)) {
      throw new BadRequestException(
        `llmAllow must exceed llmBlock — got llmAllow ${body.llmAllow} / llmBlock `
          + `${body.llmBlock}: both bands must be within [0, 1] and the allow band has to sit `
          + `strictly above the block band, or turns the judge never decided get banded`,
      );
    }
    const flips = await this.guard.setThresholds(body.agent, {
      llmAllow: body.llmAllow,
      llmBlock: body.llmBlock,
    });
    return { results: flips.map(toFlipDto) };
  }

  /** The revert: the agent's row goes and the config layer (or the globals) bands it again
   * immediately, the cascade's cached pair dropped with it. */
  @Delete(":agent")
  @ApiParam({
    name: "agent",
    description: "The agent to un-pin — exactly one, there is no \"all\": an un-pin is a "
      + "decision about a named agent. An agent with no row deletes nothing and answers the "
      + "same (the intent is already true there).",
    schema: { type: "string" },
  })
  @ApiOkResponse({
    description: "The row is gone and the config layer bands the agent again — the same way "
      + "the store's remove reads back. Never pinned: answered the same, nothing deleted.",
    schema: {
      type: "object",
      required: ["reverted"],
      properties: {
        reverted: {
          type: "boolean",
          description: "Always true — the port deletes nothing and throws nothing.",
        },
      },
    },
  })
  async remove(@Param("agent") agent: string): Promise<{ reverted: true }> {
    await this.guard.removeThresholds(agent);
    return { reverted: true };
  }
}

// Module-level helpers, never class members: TypeScript emits a private method into the .d.ts
// as a name-only `private x;`, and a non-exported module-level function is elided from the
// emit — which is what keeps pg-typed helpers out of a .d.ts this package has to resolve.

/** The service's effective view, picked key by key — the shape is scalar, so this is a copy
 * that fixes the key set rather than a transformation. */
function toViewDto(view: ThresholdView): ThresholdViewDto {
  return {
    agent: view.agent,
    llmAllow: view.llmAllow,
    llmBlock: view.llmBlock,
    source: view.source,
  };
}

/** The port's row written key by key onto the DTO — never a spread, so the key set is fixed —
 * with `updatedAt` widened to its ISO string. No write time, never null: the key stays absent. */
function toStoredDto(row: StoredThreshold): StoredThresholdDto {
  const dto: StoredThresholdDto = {
    agent: row.agent,
    llmAllow: row.llmAllow,
    llmBlock: row.llmBlock,
  };
  if (row.updatedAt !== undefined) dto.updatedAt = row.updatedAt.toISOString();
  return dto;
}

/** The service's flip, picked key by key, `previous`/`current` lifted into the nested DTO —
 * never a spread, so a wider `StoredBands` the port grows later cannot leak onto the wire. */
function toFlipDto(flip: ThresholdFlip): ThresholdFlipDto {
  return {
    agent: flip.agent,
    previous: toBandsDto(flip.previous),
    current: toBandsDto(flip.current),
  };
}

/** One band pair, picked key by key — the nested half of a flip. */
function toBandsDto(bands: StoredBands): ThresholdBandsDto {
  return { llmAllow: bands.llmAllow, llmBlock: bands.llmBlock };
}
