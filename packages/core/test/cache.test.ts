import { describe, it, expect } from "vitest";
import { TtlCache, hashContent } from "../src/cache";

describe("TtlCache", () => {
  it("returns stored values", () => {
    let t = 0;
    const c = new TtlCache<string>(3, 1000, () => t);
    c.set("a", "1");
    expect(c.get("a")).toBe("1");
  });
  it("expires entries after ttlMs", () => {
    let t = 0;
    const c = new TtlCache<string>(3, 1000, () => t);
    c.set("a", "1");
    t = 1001;
    expect(c.get("a")).toBeUndefined();
  });
  it("get refreshes recency; evicts least-recent", () => {
    let t = 0;
    const c = new TtlCache<string>(2, 10_000, () => t);
    c.set("a", "1"); t = 1; c.set("b", "2"); t = 2;
    c.get("a");                       // a now most-recent
    t = 3; c.set("c", "3");           // evicts b
    expect(c.get("b")).toBeUndefined();
    expect(c.get("a")).toBe("1");
    expect(c.get("c")).toBe("3");
    expect(c.size).toBe(2);
  });
  it("delete drops one key and leaves the rest", () => {
    let t = 0;
    const c = new TtlCache<string>(3, 1000, () => t);
    c.set("a", "1");
    c.set("b", "2");
    c.delete("a");
    expect(c.get("a")).toBeUndefined();
    expect(c.get("b")).toBe("2");
    expect(c.size).toBe(1);
    c.delete("a");                    // a second delete of a gone key is a no-op
    expect(c.size).toBe(1);
  });
  it("clear drops every key", () => {
    let t = 0;
    const c = new TtlCache<string>(3, 1000, () => t);
    c.set("a", "1");
    c.set("b", "2");
    c.clear();
    expect(c.get("a")).toBeUndefined();
    expect(c.get("b")).toBeUndefined();
    expect(c.size).toBe(0);
    expect(c.get("a")).toBeUndefined();   // still empty afterwards
  });
});

describe("hashContent", () => {
  it("normalizes whitespace and is deterministic", () => {
    expect(hashContent("hi   there")).toBe(hashContent("hi there"));
    expect(hashContent("hi there")).toBe(hashContent("hi there")); // stable across calls
    expect(hashContent("hi there")).toMatch(/^[0-9a-f]{64}$/);     // sha256 hex
  });
  it("preserves non-ASCII content (crypto, not String.hashCode)", () => {
    expect(hashContent("שלום 👋")).toMatch(/^[0-9a-f]{64}$/);
    expect(hashContent("שלום 👋")).not.toBe(hashContent("shalom 👋"));
  });
});
