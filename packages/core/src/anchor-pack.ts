import { hashContent } from "./cache";

/**
 * Anchor packs: npm data packages of labeled starter anchors that a consumer composes with its
 * own local anchors into one corpus. This module is the pure half of that story — no I/O, no
 * console, no stores: it validates a composition, namespaces the clusters, folds benign into
 * `in` at family assignment, and derives the deterministic corpus_version the rows are stamped
 * with. The write half — embed, the provenance stamp, the `removeByPack` sweep — is the
 * seeder's job; here the sweep is only a port on the store.
 *
 * Validation is loud, warnings are quiet, and the two never share a channel:
 *   · a malformed pack id or a cluster missing its pack-declared quality bar THROWS (naming the
 *     pack — and the cluster, for the bar) — a broken pack must never half-compose;
 *   · a composition with no `in` rows THROWS — the embed leg has nothing to pass;
 *   · a composition with no `out` rows WARNS through `ComposeResult.warnings` — a judge-only
 *     posture is deliberate and allowed, so it must not be a construction error; a local id that
 *     collides with a pack id WARNS the same way — namespacing should make that impossible, so
 *     the warning is the tripwire and the local row still wins. `warnings` carries nothing but
 *     composition-level warnings and that collision tripwire — never quality or id failures.
 */

/** One labeled bucket of starter utterances inside a pack family. */
export interface PackCluster { name: string; description?: string; utterances: string[] }

/**
 * The pack contract a data package ships. `id` is the namespace every cluster and row id is
 * minted under (validated at compose against `/^[a-z][a-z0-9_]*$/`); `quality` declares the
 * pack's own minimum per cluster (enforced by composeAnchors; unset = no bar).
 */
export interface AsguardAnchorPack {
  id: string;
  version: string;
  license: string;
  quality?: { minUtterancesPerCluster?: number };
  families: { in?: PackCluster[]; benign?: PackCluster[]; out?: PackCluster[] };
}

/** The consumer's own anchors, merged into the composition after the packs. */
export interface LocalAnchorGroup { cluster: string; family: "in" | "out"; utterances: string[] }

/** One corpus row the composer produced — vectors come later, at seed. */
export interface ComposedAnchor {
  id: string;
  cluster: string;
  utterance: string;
  family: "in" | "out";
  packId?: string;      // absent for local anchors
  packVersion?: string; // absent for local anchors
}

export interface ComposeResult { anchors: ComposedAnchor[]; corpusVersion: string; warnings: string[] }

/** Pack ids are namespaces minted into every row id, so they stay lower_snake. */
const PACK_ID = /^[a-z][a-z0-9_]*$/;

/** Fixed family walk order — compositions are deterministic regardless of the pack's key order. */
const FAMILIES = ["in", "benign", "out"] as const;

/** The corpus_version a composition with no packs at all keeps — the pre-pack stamp, unchanged. */
const LOCAL_ONLY_CORPUS = "asguard-v1";

/**
 * Composes packs + consumer-local anchors into one corpus. Packs come first, local anchors last
 * (local wins on an id collision — namespacing should make one impossible, and the warning in the
 * result is the tripwire that it happened anyway). Pure: the inputs are read, never mutated, and
 * the result is fresh.
 */
export function composeAnchors(
  packs: AsguardAnchorPack[],
  local?: LocalAnchorGroup[],
): ComposeResult {
  // Validation first, pack by pack: a bad id or a thin cluster is a construction error named
  // loudly enough to fix the data package, before a single row is minted.
  const seenPackIds = new Set<string>();
  for (const pack of packs) {
    if (!PACK_ID.test(pack.id)) {
      throw new Error(
        `invalid anchor pack id "${pack.id}" — pack ids must match /^[a-z][a-z0-9_]*$/`,
      );
    }
    if (seenPackIds.has(pack.id)) {
      throw new Error(
        `duplicate anchor pack id "${pack.id}" — "${pack.id}" appears twice in the packs array, `
        + `and a repeat mints two packs of rows into one namespace`,
      );
    }
    seenPackIds.add(pack.id);
    const bar = pack.quality?.minUtterancesPerCluster;
    if (bar === undefined) continue;           // no declared bar = no bar
    for (const family of FAMILIES) {
      for (const cluster of pack.families[family] ?? []) {
        if (cluster.utterances.length < bar) {
          throw new Error(
            `anchor pack "${pack.id}" cluster "${cluster.name}" has ${cluster.utterances.length} `
            + `utterance(s) — below the pack's declared quality bar of ${bar} per cluster`,
          );
        }
      }
    }
  }

  const anchors: ComposedAnchor[] = [];
  const warnings: string[] = [];
  const minted = new Set<string>();       // every row id so far — the collision tripwire
  for (const pack of packs) {
    for (const family of FAMILIES) {
      // benign folds into `in` HERE and only here — the cluster keeps its benign namespacing, so
      // the id space stays stable across the fold and familyOf never re-consults benign.
      const composed: ComposedAnchor["family"] = family === "benign" ? "in" : family;
      for (const cluster of pack.families[family] ?? []) {
        const namespaced = `${pack.id}:${cluster.name}`;
        for (const utterance of cluster.utterances) {
          const id = `${namespaced}:${utterance}`;
          minted.add(id);
          anchors.push({
            id,
            cluster: namespaced,
            utterance,
            family: composed,
            packId: pack.id,
            packVersion: pack.version,
          });
        }
      }
    }
  }
  for (const group of local ?? []) {
    for (const utterance of group.utterances) {
      const id = `${group.cluster}:${utterance}`;
      if (minted.has(id)) {
        // namespacing should make this impossible, so a hit is the spec's tripwire, not a
        // handled case: the consumer must hear that two clusters walked onto one id. The later
        // row still wins deterministically — the store is last-write-wins and the `stores`
        // spread order follows the composer's order — and local rows compose last, so the
        // usual hit (a local cluster reproducing a pack's namespace) is the local row that wins.
        warnings.push(
          `anchor id collision — "${id}" is minted more than once in this composition; the later `
          + `row wins (local anchors compose last, so a local cluster colliding with a pack wins)`,
        );
      }
      minted.add(id);
      anchors.push({
        id,
        cluster: group.cluster,
        utterance,
        family: group.family,
      });
    }
  }

  // Per composition, not per pack — local anchors count toward both sides.
  if (!anchors.some((anchor) => anchor.family === "in")) {
    throw new Error(
      "anchor composition has no in-family clusters — the embed leg has nothing to pass; "
      + "add an `in` or `benign` cluster to a pack or a local anchor group",
    );
  }
  if (!anchors.some((anchor) => anchor.family === "out")) {
    warnings.push(
      "anchor composition has no out clusters — the embed leg can never redirect "
      + "(a judge-only posture; add an `out` cluster to lift the warning)",
    );
  }

  return { anchors, corpusVersion: composeCorpusVersion(packs, local), warnings };
}

/**
 * The composed corpus_version: `id@version` segments sorted by pack id joined with `+`, plus a
 * `local:<8 hex>` digest of the local groups' content when local anchors exist. Packs present is
 * the only way to get that form — a local-only composition keeps `"asguard-v1"`, the stamp
 * already-live local rows carry, so nothing needs re-stamping.
 */
function composeCorpusVersion(packs: AsguardAnchorPack[], local?: LocalAnchorGroup[]): string {
  if (packs.length === 0) return LOCAL_ONLY_CORPUS;
  const segments = packs
    .slice()
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((pack) => `${pack.id}@${pack.version}`);
  if (local !== undefined && local.length > 0) {
    segments.push(`local:${hashContent(JSON.stringify(local)).slice(0, 8)}`);
  }
  return segments.join("+");
}
