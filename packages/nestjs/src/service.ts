import { Inject, Injectable, type OnModuleDestroy } from "@nestjs/common";
// GuardMode/Verdict come from the umbrella, not core: a type-only core import would leak into
// the emitted .d.ts and break type resolution on a non-hoisting install of the published package.
import type { AsguardWiringResult, GuardMode, Verdict } from "@triptip-org/asguard";
import type { AsguardModuleOptions } from "./module";
import { ASGUARD_OPTIONS, ASGUARD_WIRING } from "./tokens";

/** The refusal copy as shipped — deliberately domain-neutral: the words that turn a user away
 * are the consumer's voice, and `copy` in the module options replaces either half. */
export const DEFAULT_REDIRECT_COPY =
  "I can't help with that here — it's outside what I'm set up to do. Is there something else I can help with?";
export const DEFAULT_BLOCK_COPY = "I can't help with that.";

/** One row of `status()`: a registry agent, its mode, and when that mode was last written. */
export interface AgentStatus {
  agent: string;
  mode: GuardMode;
  /** Absent when the store records no write time (memory); a Date where it does (pg). */
  updatedAt?: Date;
}

/** The injectable one-call-per-turn surface. Thin on purpose: the umbrella's guard does the
 * work; this class adds the registry check on `check` and the pool teardown on destroy. */
@Injectable()
export class TopicGuardService implements OnModuleDestroy {
  /** The resolved refusal pair — the consumer's to synthesize with. */
  readonly copy: { redirect: string; block: string };

  constructor(
    @Inject(ASGUARD_OPTIONS) private readonly options: AsguardModuleOptions,
    @Inject(ASGUARD_WIRING) private readonly armed: AsguardWiringResult,
  ) {
    this.copy = {
      redirect: options.copy?.redirect ?? DEFAULT_REDIRECT_COPY,
      block: options.copy?.block ?? DEFAULT_BLOCK_COPY,
    };
  }

  /** One turn through the cascade. The registry is this service's only own rule: a configured
   * `agents` list makes an unknown agent a rejected promise, so a caller who awaits sees it
   * where they expect it. No registry → any agent passes. */
  async check(input: {
    text: string;
    identityKey: string;
    agent?: string;
    sessionId?: string;
  }): Promise<Verdict> {
    this.assertRegistered(input.agent);
    return this.armed.guard.check(input);
  }

  /** The agent's effective mode — the RAW store read, not the guard's TTL-cached view, so a
   * flip's read-back here is fresh. */
  async mode(agent: string): Promise<GuardMode> {
    return this.armed.wiring.modeStore.resolve(agent);
  }

  /** Flip one agent's mode at runtime. Registry validation is the controller's contract. */
  async setMode(agent: string, mode: GuardMode): Promise<void> {
    return this.armed.wiring.modeStore.set(agent, mode);
  }

  /** The registry, as data. An absent row falls through to the store's own `resolve`, never to
   * `config.defaultMode`: the storage arm's store was built without the creation mode, and that
   * resolved value is what `check()` actually enforces — the page must say the same thing. */
  async status(): Promise<AgentStatus[]> {
    const agents = this.options.agents ?? [];
    return Promise.all(
      agents.map(async (agent): Promise<AgentStatus> => {
        const row = await this.armed.wiring.modeStore.peek?.(agent);
        // no stored row → the same fallback the guard's check applies
        const mode = row !== undefined ? row.mode : await this.armed.wiring.modeStore.resolve(agent);
        return {
          agent,
          mode,
          // absent, not null: the memory reference records no write time at all
          ...(row?.updatedAt === undefined ? {} : { updatedAt: row.updatedAt }),
        };
      }),
    );
  }

  /** The one lifetime this package owns: the pool the wiring factory built ends here. An
   * injected bundle comes back wrapped in a no-op `close`, so the caller's storage keeps the
   * caller's lifetime. */
  async onModuleDestroy(): Promise<void> {
    await this.armed.stores.close();
  }

  private assertRegistered(agent: string | undefined): void {
    const registry = this.options.agents;
    if (registry === undefined) return; // no registry configured → any agent passes
    if (agent !== undefined && registry.includes(agent)) return;
    throw new Error(
      `asguard: agent ${agent === undefined ? "(none passed)" : `"${agent}"`} is not in the `
        + `configured registry [${registry.join(", ")}] — check() needs a configured agent`,
    );
  }
}
