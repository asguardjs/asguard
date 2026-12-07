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
// From the umbrella, not core — same rule as service.ts: the emitted .d.ts must reference only
// this package's declared dependencies (the umbrella plus the peers), so a non-hoisting install
// still resolves its types.
import type { GuardMode, Verdict } from "@triptip-org/asguard";
import { CheckBody, CheckResult, SetModeBody } from "./admin-dto";
import type { AsguardModuleOptions } from "./module";
import { TopicGuardService, type AgentStatus } from "./service";
import { ASGUARD_OPTIONS } from "./tokens";

/** One flip: what the agent's mode was, what it is now, and when the write landed. */
export interface ModeFlip {
  agent: string;
  previous: GuardMode;
  current: GuardMode;
  /** A fresh `Date` per flip — pg's mode rows carry the same shape for later reads. */
  appliedAt: Date;
}

/** `POST mode`'s reply — one entry per flipped agent (`"all"` fans out to every registry row). */
export interface ModeFlipResponse {
  results: ModeFlip[];
}

/**
 * The pipe the two POST routes carry. PER-ROUTE on purpose — never `useGlobalPipes`: the host's
 * global pipe is the host's, and an asguard module that installs one would overrule whatever
 * validation (and transformation) the consumer already runs on every route they own.
 */
const BODY_PIPE = new ValidationPipe({
  whitelist: true, // strip what no DTO property asked for — the response-shape rule, on the way in
  forbidNonWhitelisted: true, // and reject rather than silently drop: a typo'd field is a bug
  transform: true, // the handler sees the DTO class instance, not a bare body object
});

/**
 * The operator surfaces as an OPT-IN controller. This module ships no routes of its own —
 * `forRoot`/`forRootAsync` register nothing — so the consumer imports this class into their own
 * module's `controllers` array, behind THEIR auth (design.md routes it through the same
 * internal-route guard family as every other `/internal/*` endpoint; asguard ships no auth).
 *
 * The one rule the controller owns over the service: the registry. `'all'` is a controller-level
 * fan-out over `options.agents` — the service takes concrete agents only — and a concrete agent
 * must be one of the configured ones, so a typo'd agent name is a loud rejection rather than a
 * silently-created mode row. No registry → no fan-out is possible (rejected) but any concrete
 * agent is accepted, matching `check`'s rule.
 */
@Controller("internal/guard")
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
  async mode(@Param("agent") agent: string): Promise<{ agent: string; mode: GuardMode }> {
    return { agent, mode: await this.guard.mode(agent) };
  }

  /**
   * Flip one agent, or every configured one. Sequential on purpose: each flip reads before and
   * after, so the reply's `previous`/`current` are that store's real transitions, not a snapshot
   * taken before an unordered batch.
   */
  @Post("mode")
  @UsePipes(BODY_PIPE)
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

  /**
   * The Swagger console's live endpoint: one turn through the REAL cascade, with the reply cut
   * down to `CheckResult`'s seven fields. A `GET` would have been the wrong verb — the call
   * evaluates content, feeds drift's ledger, and writes a verdict row, so it is a POST.
   */
  @Post("check")
  @UsePipes(BODY_PIPE)
  async check(@Body() body: CheckBody): Promise<CheckResult> {
    const verdict = await this.guard.check({
      text: body.message,
      // the console caller may have no identity: core itself starts from the empty key when a
      // turn arrives without one, so an omitted identityKey is that same anonymous turn
      identityKey: body.identityKey ?? "",
      agent: body.agent,
    });
    return this.toResult(verdict);
  }

  /**
   * The verdict → `CheckResult` cut. EXPLICIT picks only, never a spread: a verdict carries
   * fields the operator page has no business reading (confidence, modality, latencyMs, the raw
   * `bands` bag with the decisions leg's internals, the sink's `signals`), and a spread would
   * leak whichever of those the cascade adds next. Every field the verdict has no answer for
   * stays absent — `undefined` is not serialized, so the reply carries no nulls.
   */
  private toResult(verdict: Verdict): CheckResult {
    // A literal, not `new CheckResult()` + assignment: the DTO's declared fields are defined on
    // every instance (ES2022 class fields), so an instance carries all seven keys even where the
    // verdict had no answer — the reply would serialize clean but READ as seven nulls to any
    // caller walking the object. `CheckResult` here is the type the handler returns and Swagger
    // documents; the value is plain, and only what the verdict actually said is on it.
    const result: CheckResult = { action: verdict.action, leg: verdict.leg, flagged: verdict.flagged };
    if (verdict.reason !== undefined) result.reason = verdict.reason;
    if (verdict.bands?.simIn !== undefined) result.simIn = verdict.bands.simIn;
    if (verdict.bands?.simOut !== undefined) result.simOut = verdict.bands.simOut;
    if (verdict.bands?.embedBand !== undefined) result.embedBand = verdict.bands.embedBand;
    return result;
  }

  /**
   * The fan-out list. An absent or empty registry means there is nothing to fan out over —
   * returning `{results: []}` would read as success while flipping nothing, so it is loud.
   */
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
