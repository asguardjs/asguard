import { createHash } from "node:crypto";

interface Entry<V> { value: V; at: number }

/**
 * Map-backed LRU with per-entry TTL. Map preserves insertion order, so
 * `get` = delete+set moves a hit to the most-recent end and eviction drops
 * the first (least-recently-used) key. `now` is injectable for deterministic tests.
 */
export class TtlCache<V> {
  private readonly entries = new Map<string, Entry<V>>();
  private readonly now: () => number;

  constructor(
    private readonly maxEntries: number,
    private readonly ttlMs: number,
    now: () => number = Date.now,
  ) {
    this.now = now;
  }

  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    if (this.now() - entry.at >= this.ttlMs) {
      this.entries.delete(key);              // expired → drop
      return undefined;
    }
    this.entries.delete(key);                // refresh recency
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: V): void {
    this.entries.delete(key);                // re-inserting moves an existing hit to most-recent
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;                // maxEntries === 0 guard
      this.entries.delete(oldest.value);     // evict least-recent
    }
    this.entries.set(key, { value, at: this.now() });
  }

  /** Invalidate one key — the operator set path's refresh. An absent key deletes nothing. */
  delete(key: string): void {
    this.entries.delete(key);
  }

  /** Invalidate everything — the un-scoped refresh. */
  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

/** sha256 hex of trimmed, whitespace-collapsed content — cache key for verdicts. */
export function hashContent(content: string): string {
  const normalized = content.trim().replace(/\s+/g, " ");
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}
