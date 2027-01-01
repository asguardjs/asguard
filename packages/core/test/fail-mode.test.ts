/**
 * Who decides what a model outage costs the user: the operator, not the guard.
 *
 * Fail-open is the design constant and stays the default — a broken guard must never take chat
 * down. But it is a decision, and some deployments would rather refuse a turn than let one
 * through unexamined. So the switch is theirs, per agent, persisted like `mode`.
 */
import { describe, expect, it } from "vitest";
import { createTopicGuard, type TopicGuardDeps } from "../src/orchestrator";
import { createMemoryStores } from "../src/memory-stores";
import { DriftTracker } from "../src/drift";
import {
  DEFAULT_CONFIG, type FailModeStore, type GuardInput, type GuardLeg, type LegResult,
  type LoggerPort, type Verdict,
} from "../src/types";

const FIXED_NOW_MS = new Date("2026-12-31T00:00:00Z").getTime();

const input = (over: Partial<GuardInput & { agent: string }> = {}): GuardInput & { agent: string } => ({
  modality: "text",
  content: "best time to visit Greece",
  meta: { identityKey: "identity-1", sessionId: "session-1" },
  agent: "abigail",
  ...over,
});

/** A leg that fails open — the shape both real legs return when their port is down. */
const failingLeg = (name = "decisions"): GuardLeg => ({
  name,
  modality: "text",
  supports: () => true,
  evaluate: (): Promise<LegResult> =>
    Promise.resolve({
      failedOpen: true,
      verdict: { action: "allow", confidence: 0, leg: name, modality: "text", latencyMs: 1, flagged: true },
    }),
});

/** An in-memory FailModeStore, so the tests need no database. */
function fakeFailModes(initial: Record<string, "open" | "closed"> = {}) {
  const rows = new Map<string, "open" | "closed">(Object.entries(initial));
  const writes: [string, "open" | "closed"][] = [];
  const store: FailModeStore & { failResolve?: boolean } = {
    async resolve(agent) {
      if (store.failResolve) throw new Error("settings row unreachable");
      return rows.get(agent) ?? "open"; // the default, always
    },
    async set(agent, mode) {
      writes.push([agent, mode]);
      rows.set(agent, mode);
    },
    async peek(agent) {
      const mode = rows.get(agent);
      return mode === undefined ? undefined : { mode };
    },
  };
  return { store, writes };
}

function harness(opts: { failModes?: FailModeStore; mode?: "shadow" | "enforce" } = {}) {
  const writes: unknown[] = [];
  const errors: string[] = [];
  const logger: LoggerPort = { error: (m) => void errors.push(m) };
  const sink = { write: (v: Verdict) => Promise.resolve() };
  const deps: TopicGuardDeps = {
    legs: [failingLeg()],
    drift: new DriftTracker({
      store: createMemoryStores().driftStore,
      config: DEFAULT_CONFIG,
      logger: { error: (m) => void errors.push(m) },
      now: () => new Date(FIXED_NOW_MS),
    }),
    sink: { write: (v: Verdict) => { writes.push(v); return Promise.resolve(); } },
    modes: createMemoryStores({ defaultMode: opts.mode ?? "enforce" }).modeStore,
    config: DEFAULT_CONFIG,
    logger,
    now: () => FIXED_NOW_MS,
    ...(opts.failModes && { failModes: opts.failModes }),
  };
  return { guard: createTopicGuard(deps), writes, errors };
}

describe("the fail-mode switch", () => {
  it("the default is fail-OPEN — a broken guard never takes chat down", async () => {
    const { guard, writes } = harness();
    const verdict = await guard.check(input());
    expect(verdict).toMatchObject({ action: "allow", flagged: true, leg: "decisions" });
    expect(writes).toHaveLength(1); // the sink still records what happened
  });

  it("no store wired at all is still fail-open — the pre-switch shape", async () => {
    const { guard } = harness();
    expect(await guard.check(input())).toMatchObject({ action: "allow" });
  });

  it("fail-CLOSED turns a failed leg into a block instead of an allow", async () => {
    const { guard, writes } = harness({ failModes: fakeFailModes({ abigail: "closed" }).store });
    const verdict = await guard.check(input());
    expect(verdict).toMatchObject({ action: "block", leg: "decisions", flagged: true });
    expect(writes).toHaveLength(1); // a block is a verdict like any other — it is still logged
  });

  it("the switch is PER AGENT — closing one leaves another open", async () => {
    const { guard } = harness({ failModes: fakeFailModes({ abigail: "closed" }).store });
    expect(await guard.check(input())).toMatchObject({ action: "block" });
    expect(await guard.check(input({ agent: "other" }))).toMatchObject({ action: "allow" });
  });

  it("the exposed setter flips it, and the flip takes effect on the next check", async () => {
    const { store, writes } = fakeFailModes();
    const { guard } = harness({ failModes: store });
    expect(await guard.check(input())).toMatchObject({ action: "allow" });

    await store.set("abigail", "closed"); // ← the function the operator calls
    expect(writes).toEqual([["abigail", "closed"]]);
    // no cache: the mode is resolved only when a leg actually fails, so a flip lands on the
    // very next turn and an operator is never staring at a stale switch
    expect(await guard.check(input())).toMatchObject({ action: "block" });
  });

  it("shadow mode still converts the block — flipping to shadow lifts it, like any other", async () => {
    const { guard } = harness({ failModes: fakeFailModes({ abigail: "closed" }).store, mode: "shadow" });
    const verdict = await guard.check(input());
    expect(verdict).toMatchObject({ action: "allow", flagged: true, signals: { originalAction: "block" } });
  });

  it("an unreachable switch fails OPEN — the switch itself is not a single point of blockage", async () => {
    const { store } = fakeFailModes({ abigail: "closed" });
    store.failResolve = true; // and the store is down
    const { guard } = harness({ failModes: store });
    expect(await guard.check(input())).toMatchObject({ action: "allow", flagged: true });
  });

  it("a HEALTHY leg is untouched by the switch — closing it does not block good traffic", async () => {
    const healthy: GuardLeg = {
      name: "decisions",
      modality: "text",
      supports: () => true,
      evaluate: () =>
        Promise.resolve({
          verdict: { action: "allow", confidence: 0.97, leg: "decisions", modality: "text", latencyMs: 1, flagged: false },
        }),
    };
    const writes: unknown[] = [];
    const guard = createTopicGuard({
      legs: [healthy],
      drift: new DriftTracker({
        store: createMemoryStores().driftStore,
        config: DEFAULT_CONFIG,
        logger: { error: () => {} },
        now: () => new Date(FIXED_NOW_MS),
      }),
      sink: { write: (v: Verdict) => { writes.push(v); return Promise.resolve(); } },
      modes: createMemoryStores({ defaultMode: "enforce" }).modeStore,
      failModes: fakeFailModes({ abigail: "closed" }).store,
      config: DEFAULT_CONFIG,
      logger: { error: () => {} },
      now: () => FIXED_NOW_MS,
    });
    expect(await guard.check(input())).toMatchObject({ action: "allow", flagged: false });
  });
});

describe("a fail-open is measurable — it is marked on the verdict, not just logged", () => {
  it("a failed leg's verdict carries failedOpen, so the ledger can count it", async () => {
    const { guard } = harness();
    const verdict = await guard.check(input());
    expect(verdict.failedOpen).toBe(true);
  });

  it("fail-CLOSED marks the block it produced — the operator can see the switch fired", async () => {
    const { guard } = harness({ failModes: fakeFailModes({ abigail: "closed" }).store });
    const verdict = await guard.check(input());
    expect(verdict.failedOpen).toBe(true);
    expect(verdict.action).toBe("block");
  });

  it("a healthy verdict carries no such mark — an earned allow is not a fail-open", async () => {
    const healthy: GuardLeg = {
      name: "decisions",
      modality: "text",
      supports: () => true,
      evaluate: () =>
        Promise.resolve({
          verdict: { action: "allow", confidence: 0.97, leg: "decisions", modality: "text", latencyMs: 1, flagged: false },
        }),
    };
    const guard = createTopicGuard({
      legs: [healthy],
      drift: new DriftTracker({
        store: createMemoryStores().driftStore,
        config: DEFAULT_CONFIG,
        logger: { error: () => {} },
        now: () => new Date(FIXED_NOW_MS),
      }),
      sink: { write: () => Promise.resolve() },
      modes: createMemoryStores({ defaultMode: "enforce" }).modeStore,
      config: DEFAULT_CONFIG,
      logger: { error: () => {} },
      now: () => FIXED_NOW_MS,
    });
    const verdict = await guard.check(input());
    expect(verdict.failedOpen).toBeUndefined();
  });
});

describe("the memory fail-mode store", () => {
  it("defaults to open, roundtrips a set, and peeks raw", async () => {
    const { failModeStore } = createMemoryStores();
    expect(failModeStore).toBeDefined();
    expect(await failModeStore!.resolve("never-set")).toBe("open"); // no row means open
    expect(await failModeStore!.peek!("never-set")).toBeUndefined(); // raw read, not the default
    await failModeStore!.set("agent-1", "closed");
    expect(await failModeStore!.resolve("agent-1")).toBe("closed");
    expect(await failModeStore!.peek!("agent-1")).toEqual({ mode: "closed" });
  });
});
