import { Body, Controller, Get, Inject, Param, Post } from "@nestjs/common";
// From the umbrella, not core — same rule as service.ts: the emitted .d.ts must reference only
// this package's one declared dependency, so a non-hoisting install still resolves its types.
import type { GuardMode } from "@triptip-org/asguard";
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

/** `POST mode`'s body — a concrete registry agent, or `"all"` for every configured one. */
export interface SetModeBody {
  /** `"all"` is reserved: an agent registered under that exact name is unreachable for flips. */
  agent: string | "all";
  mode: GuardMode;
}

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
