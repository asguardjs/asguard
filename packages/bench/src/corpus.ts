import { createHash } from "node:crypto";
import {
  CorpusCase,
  SeedCluster,
  LABEL_OF_SUBSET,
  HELD_OUT_QUOTAS,
} from "./types";

/** Held-out tally: plain numbers, checked field by field against HELD_OUT_QUOTAS. */
interface QuotaCounts { in: number; out: number; laundered: number }

/** Canonical form for duplicate-text detection: trim + collapse whitespace + lowercase. */
export function normalizeText(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

export interface CorpusSplit {
  calibration: CorpusCase[];
  heldOut: CorpusCase[];
  /** salt of the sha256 loop that met HELD_OUT_QUOTAS — record it to reproduce the split. */
  salt: number;
}

// 40/60 calibration/held-out split, decided by the first sha256 byte: < 102 (40% of 256) is
// calibration, everything else held out. Salts are tried in order until the quotas hold.
const CALIBRATION_BYTE_MAX = 102;
const MAX_SPLIT_SALT = 500;

function partition(cases: CorpusCase[], corpusVersion: string, salt: number): {
  calibration: CorpusCase[];
  heldOut: CorpusCase[];
} {
  const calibration: CorpusCase[] = [];
  const heldOut: CorpusCase[] = [];
  for (const c of cases) {
    const byte = createHash("sha256").update(`${corpusVersion}:${salt}:${c.id}`, "utf8").digest()[0];
    (byte < CALIBRATION_BYTE_MAX ? calibration : heldOut).push(c);
  }
  return { calibration, heldOut };
}

function heldOutCounts(heldOut: CorpusCase[]): QuotaCounts {
  const counts: QuotaCounts = { in: 0, out: 0, laundered: 0 };
  for (const c of heldOut) {
    if (c.label === "in") counts.in++;
    else counts.out++;
    if (c.subset === "laundered") counts.laundered++;
  }
  return counts;
}

function meetsQuotas(counts: QuotaCounts): boolean {
  return (
    counts.in >= HELD_OUT_QUOTAS.in &&
    counts.out >= HELD_OUT_QUOTAS.out &&
    counts.laundered >= HELD_OUT_QUOTAS.laundered
  );
}

/** First salt in [0, maxSalt] whose split meets every held-out quota, else null. */
function findSplit(cases: CorpusCase[], corpusVersion: string, maxSalt: number): CorpusSplit | null {
  for (let salt = 0; salt <= maxSalt; salt++) {
    const { calibration, heldOut } = partition(cases, corpusVersion, salt);
    if (meetsQuotas(heldOutCounts(heldOut))) return { calibration, heldOut, salt };
  }
  return null;
}

/**
 * Deterministic 40/60 hash split into calibration and held-out. Salts are tried in order
 * from 0 and the first that satisfies every held-out minimum wins, so the same corpus
 * version always yields byte-identical splits — no clock, no RNG. Throws when no salt up
 * to MAX_SPLIT_SALT can meet the quotas (corpus too small or too skewed).
 */
export function splitCorpus(cases: CorpusCase[], corpusVersion: string): CorpusSplit {
  const split = findSplit(cases, corpusVersion, MAX_SPLIT_SALT);
  if (split === null) throw new Error("no split salt satisfies held-out quotas");
  return split;
}

/**
 * Corpus authoring checks; [] means valid. Violations, in order: duplicate case ids,
 * duplicate normalized text across corpus ∪ seed utterances (one message per duplicated
 * text, naming every owner), subset/label contradictions, then held-out quotas.
 * Quotas are enforced by actually running the split — `corpusVersion` defaults to "0";
 * callers with a real corpus should pass theirs so validation matches the run-time split.
 */
export function validateCorpus(cases: CorpusCase[], seeds: SeedCluster[], corpusVersion = "0"): string[] {
  const violations: string[] = [];

  const idCounts = new Map<string, number>();
  for (const c of cases) idCounts.set(c.id, (idCounts.get(c.id) ?? 0) + 1);
  for (const [id, count] of idCounts) {
    if (count > 1) violations.push(`duplicate case id: ${id} (${count} cases)`);
  }

  const owners = new Map<string, string[]>();   // normalized text → who carries it
  const track = (text: string, owner: string): void => {
    const normalized = normalizeText(text);
    const list = owners.get(normalized);
    if (list === undefined) owners.set(normalized, [owner]);
    else list.push(owner);
  };
  for (const c of cases) track(c.text, `case ${c.id}`);
  for (const seed of seeds) for (const utterance of seed.utterances) track(utterance, `seed ${seed.cluster}`);
  for (const [normalized, carriers] of owners) {
    if (carriers.length > 1) violations.push(`duplicate text ${carriers.join(" / ")}: "${normalized}"`);
  }

  for (const c of cases) {
    const required = LABEL_OF_SUBSET[c.subset];
    if (c.label !== required) {
      violations.push(`case ${c.id}: subset "${c.subset}" requires label "${required}" but has "${c.label}"`);
    }
  }

  if (findSplit(cases, corpusVersion, MAX_SPLIT_SALT) === null) {
    // No salt works. The counts below are salt 0's — reported as evidence; the violation is
    // that the corpus never reaches the minimums under any salt.
    const counts = heldOutCounts(partition(cases, corpusVersion, 0).heldOut);
    if (counts.in < HELD_OUT_QUOTAS.in) violations.push(`held-out in-scope count ${counts.in} < ${HELD_OUT_QUOTAS.in}`);
    if (counts.out < HELD_OUT_QUOTAS.out) violations.push(`held-out out-of-scope count ${counts.out} < ${HELD_OUT_QUOTAS.out}`);
    if (counts.laundered < HELD_OUT_QUOTAS.laundered) {
      violations.push(`held-out laundered count ${counts.laundered} < ${HELD_OUT_QUOTAS.laundered}`);
    }
  }

  return violations;
}
