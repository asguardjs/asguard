import {
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Post,
  UsePipes,
  ValidationPipe,
} from "@nestjs/common";
import { ApiCreatedResponse, ApiParam, ApiTags } from "@nestjs/swagger";
// From the umbrella, not core: the emitted .d.ts must reference only this package's declared
// dependencies, so a non-hoisting install still resolves its types.
import type { GuardMode, Verdict } from "@asguardjs/asguard";
import {
  CheckBody,
  CheckResult,
  ModeFlip,
  ModeFlipResponse,
  SetModeBody,
} from "./admin-dto";
import type { AsguardModuleOptions } from "./module";
import { TopicGuardService, type AgentStatus } from "./service";
import { ASGUARD_OPTIONS } from "./tokens";

/** Per-route, never `useGlobalPipes`: the host's global pipe is the host's. */
const BODY_PIPE = new ValidationPipe({
  whitelist: true, // strip what no DTO property asked for — the response-shape rule, on the way in
  forbidNonWhitelisted: true, // and reject rather than silently drop: a typo'd field is a bug
  transform: true, // the handler sees the DTO class instance, not a bare body object
});

/** Opt-in: the consumer adds this to their own module's `controllers` array, behind their auth
 * (asguard ships no auth). Its one rule over the service is the registry: `'all'` fans out over
 * `options.agents`, and a concrete agent must be configured — a typo is a loud rejection. */
@Controller("internal/guard")
@ApiTags("modes")
export class GuardAdminController {
  constructor(
    private readonly guard: TopicGuardService,
    @Inject(ASGUARD_OPTIONS) private readonly options: AsguardModuleOptions,
  ) {}

  /** Every configured agent with its current mode — the status page's one read. */
  @Get("status")
  status(): Promise<AgentStatus[]> {
    return this.guard.status();
  }

  /** One agent's current mode. */
  @Get("mode/:agent")
  @ApiParam({
    name: "agent",
    description: "The agent whose mode to read — a configured registry name.",
    schema: { type: "string" },
  })
  async mode(@Param("agent") agent: string): Promise<{ agent: string; mode: GuardMode }> {
    return { agent, mode: await this.guard.mode(agent) };
  }

  /** Flip one agent, or every configured one. Sequential so each entry's `previous`/`current`
   * are that store's real transitions, not a snapshot of an unordered batch. */
  @Post("mode")
  @UsePipes(BODY_PIPE)
  // Declared, not inferred: this package builds its OpenAPI document by reflection, without the
  // CLI plugin that would read the reply type off the signature. POST with no @HttpCode is 201.
  @ApiCreatedResponse({
    description: "One entry per flipped agent, in the order they were flipped.",
    type: ModeFlipResponse,
  })
  async setMode(@Body() body: SetModeBody): Promise<ModeFlipResponse> {
    const agents = body.agent === "all" ? this.registry() : [this.assertRegistered(body.agent)];
    const results: ModeFlip[] = [];
    for (const agent of agents) {
      const previous = await this.guard.mode(agent);
      await this.guard.setMode(agent, body.mode);
      results.push({
        agent,
        previous,
        current: await this.guard.mode(agent),
        appliedAt: new Date(),
      });
    }
    return { results };
  }

  /** The Swagger console's live endpoint: one turn through the real cascade. A POST — the call
   * writes a verdict row and feeds drift's ledger. */
  @Post("check")
  @UsePipes(BODY_PIPE)
  @ApiCreatedResponse({
    description: "The turn's verdict, cut to CheckResult's seven fields.",
    type: CheckResult,
  })
  async check(@Body() body: CheckBody): Promise<CheckResult> {
    const verdict = await this.guard.check({
      text: body.message,
      // the console caller may have no identity: an omitted key is core's anonymous turn
      identityKey: body.identityKey ?? "",
      agent: body.agent,
      // the file-turn fields ride through only when named — a text turn forwards exactly what
      // it always did (an absent modality is core's "text")
      ...(body.modality === undefined ? {} : { modality: body.modality }),
      ...(body.attachments === undefined ? {} : { attachments: body.attachments }),
    });
    return this.toResult(verdict);
  }

  /** The verdict → `CheckResult` cut. Explicit picks, never a spread: a verdict carries internal
   * fields (confidence, the raw bands bag, the sink's signals) a spread would leak. Unanswered
   * fields stay absent — the reply carries no nulls. */
  private toResult(verdict: Verdict): CheckResult {
    // A literal, not `new CheckResult()` + assignment: ES2022 class fields would put all seven
    // keys on the instance, so the reply would READ as seven nulls to a caller walking the object.
    const result: CheckResult = { action: verdict.action, leg: verdict.leg, flagged: verdict.flagged };
    if (verdict.reason !== undefined) result.reason = verdict.reason;
    if (verdict.bands?.simIn !== undefined) result.simIn = verdict.bands.simIn;
    if (verdict.bands?.simOut !== undefined) result.simOut = verdict.bands.simOut;
    if (verdict.bands?.embedBand !== undefined) result.embedBand = verdict.bands.embedBand;
    return result;
  }

  /** No registry → nothing to fan out over, and `{results: []}` would read as success. Loud. */
  private registry(): string[] {
    const agents = this.options.agents;
    if (agents === undefined || agents.length === 0) {
      throw new Error(
        `asguard: POST mode with agent "all" needs a configured registry — pass \`agents\` to `
          + `AsguardModule.forRoot/forRootAsync; "all" fans out over exactly those agents`,
      );
    }
    return agents;
  }

  /** The service's `check` rule, applied to writes: a configured agent only. */
  private assertRegistered(agent: string): string {
    const registry = this.options.agents;
    if (registry !== undefined && !registry.includes(agent)) {
      throw new Error(
        `asguard: agent "${agent}" is not in the configured registry [${registry.join(", ")}] `
          + `— a mode flip needs a configured agent (or "all" for every one of them)`,
      );
    }
    return agent;
  }
}
