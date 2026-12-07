import {
  type AnchorRow, type AnchorStore, type DriftStore, type GuardMode, type Modality,
  type ModeStore, type VerdictSink,
} from "./types";

/**
 * The ONE canonical in-memory implementation of core's four storage ports. Until now every
 * consumer kept a private copy, and the copies diverged (the bench numbered synthesized anchors
 * off the row count and never deduped; the asguard surface pushed id-less rows through as-is,
 * made `remove` and mode `set` no-ops, and logged from its sink). This module is the reference
 * those copies retire into: it defines what "correct store behavior" means, the pg stores
 * implement the same semantics against real tables, and the contract suite asserts parity
 * between the two.
 *
 * Deliberate, pinned semantics:
 *   · `upsert` dedupes by id — replace-in-place, matching the pg `ON CONFLICT (id) DO UPDATE`
 *     the pg package pins. A caller-minted id is kept as-is; an id-less upsert synthesizes
 *     `anchor-N`, and N counts ONLY the synthesized ids (a caller's row never advances it).
 *   · `isBlocked` is `until.getTime() > Date.now()` — a window is live only while `now` is
 *     strictly before its deadline, so `now === until` is already expired. This is the exact
 *     comparison every existing wiring runs; the reference pins it rather than re-deriving it.
 *   · `unblock` deletes the identity's row outright — streak Map and window Map both — so a
 *     reset identity reads as never-blocked; an unknown key deletes nothing and throws nothing.
 *   · `listBlocked` is the raw read over the union of both Maps: every stored row, with
 *     `blockedUntil` omitted (key absent) where only a streak exists.
 *   · `mode.resolve` falls back to the configured default (the frozen "shadow" ship-state when
 *     none is given), never to anything per-agent.
 *   · `mode.peek` is the raw read — the stored row or `undefined`, never the default fallback —
 *     and carries no `updatedAt`: memory does not track write time.
 *   · `verdictSink.write` is a quiet no-op — consumers compose logging/collection on top of the
 *     port, so the reference carries none of it.
 *   · `removeByPack` sweeps only rows that carry the pack's provenance (`packId`, and with
 *     `keepVersion` only the rows whose `packVersion` matches); rows without provenance are
 *     consumer-local and structurally out of every sweep's reach.
 *   · `nearest` is the raw cosine search — EVERY row the store holds, all modalities, no
 *     `anchorFilter` — descending, truncated to `limit` (default 5); a zero-norm operand on
 *     either side scores 0 (never NaN), so such rows sort last.
 *
 * Rows come back by reference — in-memory aliasing, where pg hands back fresh query results.
 * Pure TypeScript, zero dependencies, like the rest of core.
 */

/** Narrowing applied to every `load`: rows must match each key the filter sets, key by key. */
export interface AnchorFilter { modelVersion?: string; corpusVersion?: string }

export interface StoresBundle {
  anchorStore: AnchorStore;
  modeStore: ModeStore;
  driftStore: DriftStore;
  verdictSink: VerdictSink;
}

/** The anchor corpus: dedupe-by-id upserts, synthesized ids for id-less rows. */
class MemoryAnchorStore implements AnchorStore {
  private readonly rows: AnchorRow[] = [];
  private synthCounter = 0;          // per store instance; counts only `anchor-N` mints

  constructor(private readonly filter?: AnchorFilter) {}

  async load(modality: Modality): Promise<AnchorRow[]> {
    return this.rows.filter((row) => row.modality === modality && this.matches(row));
  }

  async upsert(row: Omit<AnchorRow, "id"> & { id?: string }): Promise<AnchorRow> {
    const id = row.id ?? `anchor-${++this.synthCounter}`;
    const stored: AnchorRow = { ...row, id };
    const index = this.rows.findIndex((existing) => existing.id === id);
    if (index === -1) this.rows.push(stored);
    else this.rows[index] = stored;    // replace-in-place: insertion order survives an update
    return stored;
  }

  async remove(id: string): Promise<void> {
    const index = this.rows.findIndex((row) => row.id === id);
    if (index !== -1) this.rows.splice(index, 1);
  }

  // Pack sweep: only rows whose provenance names this pack are candidates, so a consumer-local
  // row is unreachable by construction. `keepVersion` spares just that version — the pack's
  // other versions AND its version-less rows go, which is what makes a versioned re-seed
  // idempotent. Backwards walk + splice, so the survivors keep their order.
  async removeByPack(packId: string, opts?: { keepVersion?: string }): Promise<void> {
    for (let i = this.rows.length - 1; i >= 0; i--) {
      const row = this.rows[i];
      if (row.packId !== packId) continue;
      if (opts?.keepVersion !== undefined && row.packVersion === opts.keepVersion) continue;
      this.rows.splice(i, 1);
    }
  }

  private matches(row: AnchorRow): boolean {
    return (this.filter?.modelVersion === undefined || row.modelVersion === this.filter.modelVersion)
      && (this.filter?.corpusVersion === undefined || row.corpusVersion === this.filter.corpusVersion);
  }

  // Suspect search for the demote flow: true cosine against EVERY row the store holds — all
  // modalities, `anchorFilter` untouched, since the operator here is hunting look-alikes of one
  // embedding rather than loading a corpus for the embed leg. Zero-norm on either side scores
  // 0 (never NaN), so such rows sort last under the descending sort; ties keep insertion order
  // (Array#sort is stable). Results are fresh spreads carrying `similarity` — an answer can't
  // be mutated into the corpus through it — while the vector stays aliased like every other
  // read.
  async nearest(vector: Float32Array, opts?: { limit?: number }): Promise<Array<AnchorRow & { similarity: number }>> {
    const limit = opts?.limit ?? 5;
    return this.rows
      .map((row) => ({ row, similarity: cosine(vector, row.vector) }))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, limit)
      .map(({ row, similarity }) => ({ ...row, similarity }));
  }
}

/** Dot over the shared prefix; the shorter operand just stops contributing. */
function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) sum += a[i] * b[i];
  return sum;
}

/** True cosine — dot over the product of the two norms — with the zero-vector rule: a zero-norm operand scores 0, never NaN. */
function cosine(a: Float32Array, b: Float32Array): number {
  const denom = Math.sqrt(dot(a, a)) * Math.sqrt(dot(b, b));
  return denom === 0 ? 0 : dot(a, b) / denom;
}

/** Per-agent modes over a Map; an unset agent resolves to the configured default. */
class MemoryModeStore implements ModeStore {
  private readonly modes = new Map<string, GuardMode>();

  constructor(private readonly fallback: GuardMode) {}

  async resolve(agent: string): Promise<GuardMode> {
    return this.modes.get(agent) ?? this.fallback;
  }

  async set(agent: string, mode: GuardMode): Promise<void> {
    this.modes.set(agent, mode);
  }

  // The raw read: the stored row, or nothing. No defaultMode here — an operator surface asks
  // "has this agent ever been pinned?" and the fallback is resolve's answer, not the row's.
  // No updatedAt either: a Map of modes records no write time, so the field stays absent
  // (key not present), which the port allows.
  async peek(agent: string): Promise<{ mode: GuardMode } | undefined> {
    const mode = this.modes.get(agent);
    return mode === undefined ? undefined : { mode };
  }
}

/** Streaks and block windows over two Maps; a window is live only strictly before its deadline. */
class MemoryDriftStore implements DriftStore {
  private readonly streaks = new Map<string, number>();
  private readonly blockedUntil = new Map<string, Date>();

  async isBlocked(identityKey: string): Promise<boolean> {
    const until = this.blockedUntil.get(identityKey);
    return until !== undefined && until.getTime() > Date.now();
  }

  async getStreak(identityKey: string): Promise<number> {
    return this.streaks.get(identityKey) ?? 0;
  }

  async setStreak(identityKey: string, streak: number): Promise<void> {
    this.streaks.set(identityKey, streak);
  }

  async block(identityKey: string, until: Date): Promise<void> {
    this.blockedUntil.set(identityKey, until);
  }

  // A row exists only while it matters: the reset deletes BOTH halves, so a reset identity
  // reads as never-blocked (the streak gone, not merely unblocked — expiry alone would have
  // left the persisted streak behind to re-block the next redirect). Maps ignore absent keys,
  // so an unknown identity deletes nothing and throws nothing.
  async unblock(identityKey: string): Promise<void> {
    this.streaks.delete(identityKey);
    this.blockedUntil.delete(identityKey);
  }

  // The raw read: the union of both Maps, one row per key — `block` alone can land a window
  // with no streak, and `setStreak` alone a streak with no window. `blockedUntil` is attached
  // to the result ONLY where a window exists, so a streak-only row omits the key entirely
  // (same absence convention `peek` uses for `updatedAt`).
  async listBlocked(): Promise<Array<{ identityKey: string; streak: number; blockedUntil?: Date }>> {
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
    return rows;
  }
}

/** The quiet sink is stateless, so one instance serves every bundle. */
const QUIET_SINK: VerdictSink = { write: async () => {} };

/**
 * Assembles the four reference stores. `defaultMode` seeds the mode fallback (absent → the
 * frozen "shadow" ship-state); `anchorFilter` narrows every anchor `load` to the corpus/model
 * versions the consumer's legs were built against.
 */
export function createMemoryStores(
  opts?: { defaultMode?: GuardMode; anchorFilter?: AnchorFilter },
): StoresBundle {
  return {
    anchorStore: new MemoryAnchorStore(opts?.anchorFilter),
    modeStore: new MemoryModeStore(opts?.defaultMode ?? "shadow"),
    driftStore: new MemoryDriftStore(),
    verdictSink: QUIET_SINK,
  };
}
