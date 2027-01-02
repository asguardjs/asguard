import {
  type AnchorRow, type AnchorStore, type DriftStore, type FailMode, type FailModeStore,
  type GuardMode, type Modality, type ModeStore, type StoredBands, type ThresholdStore,
  type VerdictSink,
} from "./types";

/** The canonical in-memory reference for core's five storage ports — the pg stores mirror its
 *  semantics and the contract suite asserts parity against them. Rows come back by reference
 *  (in-memory aliasing, where pg hands back fresh query results). */

/** Rows must match each key the filter sets, key by key. */
export interface AnchorFilter { modelVersion?: string; corpusVersion?: string }

export interface StoresBundle {
  anchorStore: AnchorStore;
  modeStore: ModeStore;
  driftStore: DriftStore;
  verdictSink: VerdictSink;
  /** Optional — pre-existing third-party bundles still satisfy the shape; memory always provides one. */
  thresholdStore?: ThresholdStore;
  /** Optional for the same reason. Memory always provides one, defaulting to fail-open. */
  failModeStore?: FailModeStore;
}

/** The anchor corpus: dedupe-by-id upserts, synthesized ids for id-less rows. */
class MemoryAnchorStore implements AnchorStore {
  private readonly rows: AnchorRow[] = [];
  private synthCounter = 0;          // counts only synthesized ids — a caller's row never advances it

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

  async removeByPack(packId: string, opts?: { keepVersion?: string }): Promise<void> {
    // backwards walk + splice, so the survivors keep their order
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

  async nearest(vector: Float32Array, opts?: { limit?: number }): Promise<Array<AnchorRow & { similarity: number }>> {
    // results are fresh spreads — an answer can't be mutated into the corpus through it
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

/** True cosine; a zero-norm operand scores 0, never NaN. */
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

  async peek(agent: string): Promise<{ mode: GuardMode } | undefined> {
    // the raw read: the stored row or nothing — no defaultMode fallback, no updatedAt
    const mode = this.modes.get(agent);
    return mode === undefined ? undefined : { mode };
  }
}

/** The fail-mode switch over a Map; no row means fail-open, which is the design constant. */
class MemoryFailModeStore implements FailModeStore {
  private readonly modes = new Map<string, FailMode>();

  async resolve(agent: string): Promise<FailMode> {
    return this.modes.get(agent) ?? "open";
  }

  async set(agent: string, mode: FailMode): Promise<void> {
    this.modes.set(agent, mode);
  }

  async peek(agent: string): Promise<{ mode: FailMode } | undefined> {
    const mode = this.modes.get(agent);
    return mode === undefined ? undefined : { mode };
  }
}

/** Per-agent judge bands over a Map; no row means the config globals band the check. */
class MemoryThresholdStore implements ThresholdStore {
  private readonly bands = new Map<string, StoredBands>();

  async resolve(agent: string): Promise<StoredBands | undefined> {
    return this.bands.get(agent);
  }

  async set(agent: string, bands: StoredBands): Promise<void> {
    this.bands.set(agent, bands);
  }

  async remove(agent: string): Promise<void> {
    this.bands.delete(agent);
  }

  async peek(agent: string): Promise<{ llmAllow: number; llmBlock: number; updatedAt: Date } | undefined> {
    // fresh per call — memory keeps no write time, yet this operator surface expects one
    // (unlike ModeStore.peek); pg's is the persisted timestamp
    const bands = this.bands.get(agent);
    return bands === undefined ? undefined : { ...bands, updatedAt: new Date() };
  }

  async list(): Promise<Array<StoredBands & { agent: string; updatedAt?: Date }>> {
    // insertion order — the order the operator pinned them in. Every row mints its own stamp,
    // exactly as peek does; remove already took the row out, so the list tracks the table.
    return [...this.bands.entries()].map(([agent, bands]) => ({
      ...bands,
      agent,
      updatedAt: new Date(),
    }));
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

  async unblock(identityKey: string): Promise<void> {
    // the streak goes WITH the window: it persists across a block by design, so expiry alone
    // would leave it behind to re-block the next redirect
    this.streaks.delete(identityKey);
    this.blockedUntil.delete(identityKey);
  }

  async listBlocked(): Promise<Array<{ identityKey: string; streak: number; blockedUntil?: Date }>> {
    // the union of both Maps; `blockedUntil` attached only where a window exists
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

/** `defaultMode` seeds the mode fallback; `anchorFilter` narrows every anchor `load`. */
export function createMemoryStores(
  opts?: { defaultMode?: GuardMode; anchorFilter?: AnchorFilter },
): StoresBundle {
  return {
    anchorStore: new MemoryAnchorStore(opts?.anchorFilter),
    modeStore: new MemoryModeStore(opts?.defaultMode ?? "shadow"),
    failModeStore: new MemoryFailModeStore(),
    driftStore: new MemoryDriftStore(),
    verdictSink: QUIET_SINK,
    thresholdStore: new MemoryThresholdStore(),
  };
}
