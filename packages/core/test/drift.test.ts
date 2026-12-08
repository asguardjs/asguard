import { describe, expect, it } from "vitest";
import { DriftTracker } from "../src/drift";
import {
  DEFAULT_CONFIG,
  type DriftStore, type LoggerPort, type TopicGuardConfig,
} from "../src/types";

// ─── fixtures ───

/** Pinned instant — never ticks, so the block deadline is assertable exactly. */
const FIXED_NOW = new Date(1_700_000_000_000);
const now = () => FIXED_NOW;
const expectedDeadline = (hours: number) => new Date(FIXED_NOW.getTime() + hours * 3_600_000);

/** In-memory DriftStore recording every `block` call; named methods can be made to reject. */
class FakeDriftStore implements DriftStore {
  readonly streaks = new Map<string, number>();
  readonly blockedUntil = new Map<string, Date>();
  readonly blockCalls: Array<{ identityKey: string; until: Date }> = [];
  failOn: Array<keyof DriftStore> = [];

  private error = new Error("store down");

  isBlocked(identityKey: string): Promise<boolean> {
    if (this.failOn.includes("isBlocked")) return Promise.reject(this.error);
    return Promise.resolve(this.blockedUntil.has(identityKey));
  }
  getStreak(identityKey: string): Promise<number> {
    if (this.failOn.includes("getStreak")) return Promise.reject(this.error);
    return Promise.resolve(this.streaks.get(identityKey) ?? 0);
  }
  setStreak(identityKey: string, streak: number): Promise<void> {
    if (this.failOn.includes("setStreak")) return Promise.reject(this.error);
    this.streaks.set(identityKey, streak);
    return Promise.resolve();
  }
  block(identityKey: string, until: Date): Promise<void> {
    if (this.failOn.includes("block")) return Promise.reject(this.error);
    this.blockedUntil.set(identityKey, until);
    this.blockCalls.push({ identityKey, until });
    return Promise.resolve();
  }
  // unblock/listBlocked stay plain — the failOn grid covers only the four calls the cascade
  // makes; these two serve the port's admin surface and own no rejection cases here.
  unblock(identityKey: string): Promise<void> {
    this.streaks.delete(identityKey);
    this.blockedUntil.delete(identityKey);
    return Promise.resolve();
  }
  listBlocked(): Promise<Array<{ identityKey: string; streak: number; blockedUntil?: Date }>> {
    const rows: Array<{ identityKey: string; streak: number; blockedUntil?: Date }> = [];
    for (const identityKey of new Set([...this.streaks.keys(), ...this.blockedUntil.keys()])) {
      const row: { identityKey: string; streak: number; blockedUntil?: Date } = {
        identityKey,
        streak: this.streaks.get(identityKey) ?? 0,
      };
      const until = this.blockedUntil.get(identityKey);
      if (until !== undefined) row.blockedUntil = until;
      rows.push(row);
    }
    return Promise.resolve(rows);
  }
}

function fakeLogger() {
  const errors: Array<{ message: string; meta?: Record<string, unknown> }> = [];
  const logger: LoggerPort = { error: (message, meta) => void errors.push({ message, meta }) };
  return { logger, errors };
}

function makeTracker(opts: { config?: Partial<TopicGuardConfig>; failOn?: Array<keyof DriftStore> } = {}) {
  const store = new FakeDriftStore();
  if (opts.failOn !== undefined) store.failOn = opts.failOn;
  const config: TopicGuardConfig = { ...DEFAULT_CONFIG, ...opts.config };
  const { logger, errors } = fakeLogger();
  const tracker = new DriftTracker({ store, config, logger, now });
  return { tracker, store, config, errors };
}

describe("DriftTracker", () => {
  it("supports the store passthrough: isBlocked reads the store's block state", async () => {
    const { tracker, store } = makeTracker();
    expect(await tracker.isBlocked("id")).toBe(false);
    store.blockedUntil.set("id", expectedDeadline(24));
    expect(await tracker.isBlocked("id")).toBe(true);
  });

  it("allow resets the streak: 2 redirects → allow → redirect → streak 1, not blocked", async () => {
    const { tracker, store } = makeTracker();
    await tracker.record("id", "redirect");
    await tracker.record("id", "redirect");
    expect(store.streaks.get("id")).toBe(2);

    expect(await tracker.record("id", "allow")).toEqual({ blocked: false });
    expect(store.streaks.get("id")).toBe(0);

    expect(await tracker.record("id", "redirect")).toEqual({ blocked: false });
    expect(store.streaks.get("id")).toBe(1);
    expect(store.blockCalls).toHaveLength(0);
  });

  it("3 consecutive redirects → blocked, store.block called with the injected now + 24h", async () => {
    const { tracker, store } = makeTracker();
    expect(await tracker.record("id", "redirect")).toEqual({ blocked: false });   // 1/3
    expect(await tracker.record("id", "redirect")).toEqual({ blocked: false });   // 2/3
    expect(await tracker.record("id", "redirect")).toEqual({ blocked: true });    // 3/3 → threshold

    expect(store.blockCalls).toEqual([{ identityKey: "id", until: expectedDeadline(24) }]);
    expect(store.streaks.get("id")).toBe(3);
    expect(await tracker.isBlocked("id")).toBe(true);
  });

  it("threshold and window are both config-driven: 2 redirects + driftBlockHours 5", async () => {
    const { tracker, store } = makeTracker({ config: { driftStreakThreshold: 2, driftBlockHours: 5 } });
    expect(await tracker.record("id", "redirect")).toEqual({ blocked: false });
    expect(await tracker.record("id", "redirect")).toEqual({ blocked: true });
    expect(store.blockCalls).toEqual([{ identityKey: "id", until: expectedDeadline(5) }]);
  });

  it("a block verdict never touches the streak and persists nothing", async () => {
    const { tracker, store } = makeTracker();
    await tracker.record("id", "redirect");
    expect(await tracker.record("id", "block")).toEqual({ blocked: true });
    expect(store.streaks.get("id")).toBe(1);
    expect(store.blockCalls).toHaveLength(0);
  });

  it("allow while a block is active still resets the streak, and never lifts the block", async () => {
    const { tracker, store } = makeTracker();
    await tracker.record("id", "redirect");
    await tracker.record("id", "redirect");
    await tracker.record("id", "redirect");                     // 3/3 → blocked
    expect(store.blockedUntil.has("id")).toBe(true);

    // design letter: "streak resets on any ALLOW" — no blocked-state exception
    expect(await tracker.record("id", "allow")).toEqual({ blocked: false });
    expect(store.streaks.get("id")).toBe(0);
    expect(await tracker.isBlocked("id")).toBe(true);           // isBlocked stays the sole gate
  });

  it("after a drift block, further redirects neither extend the block nor the streak", async () => {
    const { tracker, store } = makeTracker();
    await tracker.record("id", "redirect");
    await tracker.record("id", "redirect");
    await tracker.record("id", "redirect");
    const firstBlock = store.blockCalls[0].until;

    expect(await tracker.record("id", "redirect")).toEqual({ blocked: true });
    expect(store.blockCalls).toEqual([{ identityKey: "id", until: firstBlock }]);   // no second block call
    expect(store.streaks.get("id")).toBe(3);                                        // unchanged
  });

  it("without an injected clock, the default clock still yields a future deadline", async () => {
    const store = new FakeDriftStore();
    const tracker = new DriftTracker({ store, config: DEFAULT_CONFIG });   // no `now`, no logger
    for (let i = 0; i < DEFAULT_CONFIG.driftStreakThreshold; i++) await tracker.record("id", "redirect");
    expect(store.blockCalls).toHaveLength(1);
    expect(store.blockCalls[0].until.getTime()).toBeGreaterThan(Date.now());
  });

  // ─── fail-open: any store failure resolves {blocked:false} and logs — never breaks the turn ───

  for (const method of ["getStreak", "setStreak", "block", "isBlocked"] as const) {
    it(`redirect + store.${method} rejecting → {blocked:false} + logger.error`, async () => {
      const { tracker, store, config, errors } = makeTracker({ failOn: [method] });
      if (method === "block") {
        // seed one deflection short of the threshold so this redirect reaches the block call
        store.streaks.set("id", config.driftStreakThreshold - 1);
      }
      expect(await tracker.record("id", "redirect")).toEqual({ blocked: false });
      expect(errors).toHaveLength(1);
      expect(errors[0].message).toContain("drift");
      expect(errors[0].meta).toMatchObject({ identityKey: "id", action: "redirect" });
    });
  }

  it("allow + store.setStreak rejecting → {blocked:false} + logger.error", async () => {
    const { tracker, errors } = makeTracker({ failOn: ["setStreak"] });
    expect(await tracker.record("id", "allow")).toEqual({ blocked: false });
    expect(errors).toHaveLength(1);
    expect(errors[0].meta).toMatchObject({ identityKey: "id", action: "allow" });
  });

  it("isBlocked fails open (false) instead of rejecting when the store is down", async () => {
    const { tracker, errors } = makeTracker({ failOn: ["isBlocked"] });
    expect(await tracker.isBlocked("id")).toBe(false);
    expect(errors).toHaveLength(1);
  });
});
