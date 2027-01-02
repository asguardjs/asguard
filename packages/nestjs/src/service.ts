import { Inject, Injectable, type OnModuleDestroy } from "@nestjs/common";
// From the umbrella, not core: a core import would leak into the emitted .d.ts (and into dist's
// runtime requires) and break resolution on a non-hoisting install of the published package.
import {
  resolveThresholds,
  type AsguardWiringResult,
  type Attachment,
  type GuardMode,
  type Modality,
  type StoredBands,
  type Verdict,
} from "@asguardjs/asguard";
import { AdminRequiresPgError } from "./admin-context";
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

/** Which layer is banding an agent's judge: a `thresholdStore` row ("stored"), a
 * `thresholdsByAgent` entry carrying `llmAllow` ("constructor"), or the config globals
 * ("default"). */
export type ThresholdSource = "stored" | "constructor" | "default";

/** One row of `thresholds()`: an agent's effective judge bands and the layer that supplied them. */
export interface ThresholdView {
  agent: string;
  llmAllow: number;
  llmBlock: number;
  source: ThresholdSource;
}

/** One entry of `setThresholds()`: the pair the agent was banding with, and the pair written. */
export interface ThresholdFlip {
  agent: string;
  previous: StoredBands;
  current: StoredBands;
}

/** One row of `storedThresholds()`: a pinned agent's bands and — where the store tracks a write
 * time (pg) — when they were last changed. */
export interface StoredThreshold {
  agent: string;
  llmAllow: number;
  llmBlock: number;
  updatedAt?: Date;
}

/** The wired threshold store, as the umbrella's bundle types it — derived from the umbrella, so
 * this package's emitted declarations never reference core directly. */
type ThresholdStoreOf = NonNullable<AsguardWiringResult["stores"]["thresholdStore"]>;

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
   * where they expect it. No registry → any agent passes. `modality`/`attachments` are the
   * umbrella's additive file-turn fields — an absent `modality` is a text turn, exactly as
   * before this shape existed. */
  async check(input: {
    text: string;
    identityKey: string;
    agent?: string;
    sessionId?: string;
    modality?: Modality;
    attachments?: Attachment[];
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

  // ─── the thresholds API: an operator's per-agent judge bands ───────────────────
  // Reads answer wherever the boot can answer honestly — a boot with no wired `thresholdStore`
  // still reports the pair the cascade is actually banding on, with the `source` saying where it
  // came from. Writes are the opposite: one that would not persist must not pretend to succeed,
  // so they raise `AdminRequiresPgError` instead (the admin-context precedent — on a storage
  // question, silence is a lie).

  /** One agent's effective judge bands and the layer supplying them: the threshold store's row
   * (read through `peek`, falling back to `resolve` where a store offers no peek) → "stored";
   * else a `thresholdsByAgent` entry carrying `llmAllow` → "constructor"; else "default". The
   * VALUES are always the effective pair — the stored row when one exists, otherwise
   * `resolveThresholds` over the config layers — so an operator page built on this shows the
   * pair the agent bands on. Same-process sets always agree with `check()` (each write drops
   * the cascade's cached pair as it lands); an external table write can lead the cascade by up
   * to the two-minute cache window, and a store outage bands the cascade on config while a
   * read here still answers the stored pair. Reads are open — no registry check, exactly like
   * `mode()` — because an unknown agent's honest answer is the globals. */
  async thresholds(agent: string): Promise<ThresholdView> {
    const row = await this.thresholdStoreRead(agent);
    if (row !== undefined) {
      return { agent, llmAllow: row.llmAllow, llmBlock: row.llmBlock, source: "stored" };
    }
    const resolved = resolveThresholds(this.armed.wiring.config, agent);
    // an entry overriding other legs but carrying no `llmAllow` says nothing about the judge,
    // so it reads as "default" — which is what the judge is banding on
    const source: ThresholdSource =
      this.armed.wiring.config.thresholdsByAgent?.[agent]?.llmAllow !== undefined
        ? "constructor"
        : "default";
    return { agent, llmAllow: resolved.llmAllow, llmBlock: resolved.llmBlock, source };
  }

  /** Pin one agent's judge bands — or every registered one, with `"all"` — durably, and drop
   * each agent's cached pair right after its write so the very next `check()` bands on the new
   * pair instead of the cache window's. The bands are validated BEFORE anything is written,
   * once for the whole fan-out: a bad body half-writes nothing. Each entry reports that agent's
   * own previous pair, read just before its write (the config pair on a first pin, the stored
   * one on a re-pin). */
  async setThresholds(agent: string | "all", bands: StoredBands): Promise<ThresholdFlip[]> {
    const targets = agent === "all" ? this.registry() : [this.assertWritable(agent)];
    this.assertBands(bands);
    const store = this.requireThresholdStore("setThresholds");
    const flips: ThresholdFlip[] = [];
    for (const target of targets) {
      const before = await this.thresholds(target);
      await store.set(target, bands);
      this.armed.wiring.refreshThresholds(target);
      flips.push({
        agent: target,
        previous: { llmAllow: before.llmAllow, llmBlock: before.llmBlock },
        current: { ...bands },
      });
    }
    return flips;
  }

  /** Un-pin one agent: the config layer (or the globals) bands it again immediately, the same
   * way the store's `remove` reads back. An agent with no row deletes nothing and resolves —
   * "never pinned" is not an error, the port's own contract. Exactly one agent: unlike
   * `setThresholds` there is no `"all"` — an un-pin is a decision about a named agent. */
  async removeThresholds(agent: string): Promise<void> {
    this.assertWritable(agent);
    const store = this.requireThresholdStore("removeThresholds");
    await store.remove(agent);
    this.armed.wiring.refreshThresholds(agent);
  }

  /** Every pinned row, as the store lists it. The store's own `list` is preferred — the
   * registry-blind read, so an override whose agent left the registry stays discoverable (the
   * spec's "orphans are discoverable"). Only a port WITHOUT `list` falls back to enumerating the
   * registry, and that fallback has a named blind spot: it cannot see a row for an agent the
   * registry no longer carries, so such a row is absent here, not hidden by error. A boot with
   * no wired store is honestly empty: nothing is pinned anywhere, and a write would have said so
   * loudly. */
  async storedThresholds(): Promise<StoredThreshold[]> {
    const store = this.armed.stores.thresholdStore;
    if (store === undefined) return [];
    if (store.list) {
      return (await store.list()).map(({ agent, llmAllow, llmBlock, updatedAt }) => ({
        agent,
        llmAllow,
        llmBlock,
        // absent, not null: a store that records no write time (memory) names no Date at all
        ...(updatedAt === undefined ? {} : { updatedAt }),
      }));
    }
    const rows: StoredThreshold[] = [];
    for (const agent of this.options.agents ?? []) {
      // a peek-less store's `resolve` yields the bare pair, lifted into the peek shape — no
      // write time, the same absence a memory store's peek never fills
      const row: { llmAllow: number; llmBlock: number; updatedAt?: Date } | undefined = store.peek
        ? await store.peek(agent)
        : await store.resolve(agent).then((bands) => (bands === undefined ? undefined : { ...bands }));
      if (row === undefined) continue;
      rows.push({
        agent,
        llmAllow: row.llmAllow,
        llmBlock: row.llmBlock,
        // absent, not null: a store that records no write time (memory) names no Date at all
        ...(row.updatedAt === undefined ? {} : { updatedAt: row.updatedAt }),
      });
    }
    return rows;
  }

  /** The wired threshold store, typed off the umbrella's own bundle so this package's emitted
   * types never name core directly. */
  private thresholdStore(): ThresholdStoreOf | undefined {
    return this.armed.stores.thresholdStore;
  }

  /** The read behind `thresholds`/`storedThresholds`: the store's `peek` where it offers one
   * (the raw row with its write time), `resolve` where it doesn't — the port marks `peek`
   * optional, so a pre-API third-party store still answers. */
  private async thresholdStoreRead(agent: string): Promise<StoredBands | undefined> {
    const store = this.thresholdStore();
    if (store === undefined) return undefined;
    return store.peek ? store.peek(agent) : store.resolve(agent);
  }

  /** The write-side gate: no wired store, no pretend success. */
  private requireThresholdStore(surface: string): ThresholdStoreOf {
    const store = this.thresholdStore();
    if (store === undefined) throw new AdminRequiresPgError(surface);
    return store;
  }

  /** The one refusal rule the API has: both bands inside [0, 1] and the allow band strictly
   * above the block band. Anything else would band turns the judge never decided, so it is
   * refused before a single write happens. */
  private assertBands(bands: StoredBands): void {
    const inRange = (band: number): boolean => Number.isFinite(band) && band >= 0 && band <= 1;
    if (!inRange(bands.llmAllow) || !inRange(bands.llmBlock) || bands.llmAllow <= bands.llmBlock) {
      throw new Error(
        `asguard: threshold bands refused — llmAllow ${bands.llmAllow} / llmBlock ${bands.llmBlock}: `
          + `both bands must be within [0, 1] and llmAllow must exceed llmBlock`,
      );
    }
  }

  /** The registry rule on writes: a configured agent only. No registry leaves the writes open,
   * exactly as `check` does — the registry is an operator's list, not a requirement. */
  private assertWritable(agent: string): string {
    const registry = this.options.agents;
    if (registry !== undefined && !registry.includes(agent)) {
      throw new Error(
        `asguard: agent "${agent}" is not in the configured registry [${registry.join(", ")}] `
          + `— a threshold write needs a configured agent (or "all" for every one of them)`,
      );
    }
    return agent;
  }

  /** `"all"` fans the registry, and there must be a registry to fan: an empty reply would read
   * as success while pinning nothing. The POST mode fan-out's refusal, named for this surface. */
  private registry(): string[] {
    const agents = this.options.agents;
    if (agents === undefined || agents.length === 0) {
      throw new Error(
        `asguard: setThresholds "all" needs a configured registry — pass \`agents\` to `
          + `AsguardModule.forRoot/forRootAsync; "all" fans out over exactly those agents`,
      );
    }
    return agents;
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
