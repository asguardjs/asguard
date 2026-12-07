import { Inject, Injectable, type OnModuleDestroy } from "@nestjs/common";
// GuardMode/Verdict come from the umbrella, not core: the umbrella re-exports them, and this
// package's one dependency is the umbrella — a type-only core import would leak into the
// emitted .d.ts and break type resolution on a non-hoisting install of the published package.
import type { AsguardWiringResult, GuardMode, Verdict } from "@triptip-org/asguard";
import type { AsguardModuleOptions } from "./module";
import { ASGUARD_OPTIONS, ASGUARD_WIRING } from "./tokens";

/**
 * The refusal copy as shipped — deliberately domain-neutral, because the words that turn a
 * user away are the consumer's voice, not asguard's. `copy` in the module options replaces
 * either half; the consumer synthesizes the reply itself (this package ships WORDS, never the
 * execution — no endpoint, no reply, no persistence).
 */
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

/**
 * The injectable one-call-per-turn surface. Thin on purpose: the umbrella's guard does the
 * work, this class is DI-shaped access to it plus the module's own two rules — the registry
 * check on `check`, and the factory-owned pool teardown on destroy.
 */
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

  /**
   * One turn through the cascade. The registry is this service's only own rule: when the
   * module configured `agents`, the agent naming the turn must be one of them — a missing or
   * unknown agent is a caller bug, so it is loud, and it is a REJECTION (not a synchronous
   * throw) so a caller who awaits sees it where they expect it. No registry → any agent
   * passes, exactly as before the registry existed.
   */
  async check(input: {
    text: string;
    identityKey: string;
    agent?: string;
    sessionId?: string;
  }): Promise<Verdict> {
    this.assertRegistered(input.agent);
    return this.armed.guard.check(input);
  }

  /**
   * The agent's effective mode — the wiring's RAW store read, not the guard's cached view:
   * the flip's read-back here is fresh, while `check()`'s hot path reads modes through a TTL
   * cache (core's `modeCacheTtlMs`, 15s), so a flip reaches verdicts within that window.
   */
  async mode(agent: string): Promise<GuardMode> {
    return this.armed.wiring.modeStore.resolve(agent);
  }

  /** Flip one agent's mode at runtime. Registry validation is the controller's contract. */
  async setMode(agent: string, mode: GuardMode): Promise<void> {
    return this.armed.wiring.modeStore.set(agent, mode);
  }

  /**
   * The registry, as data — one row per configured agent. `peek` is the raw read (a stored row
   * or nothing), so a stored row reports its own mode and write time — the pinned-vs-defaulted
   * distinction an operator surface wants. An ABSENT row falls through to the store's own
   * `resolve`, not to `config.defaultMode`: a storage arm whose mode store was built without
   * the creation mode (storage-pg's bundle — the umbrella never forwards it) falls back to
   * "shadow", and that is the mode `check()` actually enforces, so the operator page has to
   * say the same thing `mode()` says. No registry → an empty list; the service takes concrete
   * agents only, and any `'all'` fan-out is the controller's contract, never this method's.
   */
  async status(): Promise<AgentStatus[]> {
    const agents = this.options.agents ?? [];
    return Promise.all(
      agents.map(async (agent): Promise<AgentStatus> => {
        const row = await this.armed.wiring.modeStore.peek?.(agent);
        // no stored row → the same fallback the guard's check applies (never config.defaultMode
        // on its own, which on the pg arm disagrees with the store)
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

  /**
   * The one lifetime this package owns: the pool the WIRING factory built (the `pg` path)
   * ends here. `stores` is always present (plan 9 made the wiring echo the bundle it armed
   * with on every boot path) and an injected bundle comes back wrapped in a no-op `close`, so
   * this resolves without touching the caller's storage and injected storage keeps the
   * caller's lifetime.
   */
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
