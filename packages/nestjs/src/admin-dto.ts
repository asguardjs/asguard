import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { IsIn, IsInt, IsOptional, IsString, Length } from "class-validator";
// GuardMode is a type-only import from the umbrella, same rule as service.ts: the emitted
// .d.ts references only what this package declares (the umbrella plus the peers below).
import type { GuardMode } from "@triptip-org/asguard";

/**
 * The three modes an agent can sit in, spelled out for `@IsIn`/Swagger: the umbrella's
 * `GuardMode` is a type-only import, so it is not a value the runtime can validate against.
 */
const MODES = ["shadow", "enforce", "disabled"] as const;

/**
 * The two anchor families, spelled out for `@IsIn`/Swagger. A row itself carries no family —
 * family is a property of the CLUSTER (the consumer's `anchors` map, answered at runtime by
 * `wiring.familyOf`) — but an operator naming a new cluster has to say which side it feeds,
 * and these are the only two answers.
 */
export const FAMILIES = ["in", "out"] as const;

/**
 * The modalities the port knows, spelled out for the list route's `?modality=` filter. The
 * corpus itself is text-only until another modality ships — the bodies accept `text` alone —
 * but a consumer may seed other rows into the store, and the operator's view has to reach
 * them. Exported because the controller validates the query parameter against it (the same
 * runtime value the `@IsIn` below reads).
 */
export const MODALITIES = ["text", "image", "pdf", "audio", "video"] as const;

/**
 * The one modality an operator-authored utterance may arrive as. A single value, spelled out
 * because `@IsIn(["text"])` is the CONTRACT, not a placeholder: no route here accepts a vector,
 * so no route here can accept an image either — every write path embeds text it was given.
 */
const TEXT_ONLY = ["text"] as const;

/**
 * `POST mode`'s body — a concrete registry agent, or `"all"` for every configured one. This was
 * an interface on the controller; it is a class because interfaces leave nothing at runtime for
 * Swagger's reflection (or the `ValidationPipe`) to read.
 */
export class SetModeBody {
  /** `"all"` is reserved: an agent registered under that exact name is unreachable for flips. */
  @ApiProperty({
    description: 'The agent to flip — a configured registry name, or "all" for every configured one.',
    type: String,
    example: "abigail",
  })
  @IsString()
  agent!: string | "all";

  @ApiProperty({
    description: "The mode to pin: shadow logs and allows, enforce deflects, disabled is off.",
    enum: [...MODES],
    example: "shadow",
  })
  @IsIn([...MODES])
  mode!: GuardMode;
}

/**
 * One flip, as `POST mode` reports it: what the agent's mode was, what it is now, and when
 * the write landed. A class, not the interface it started as, for the same reason
 * `SetModeBody` is: interfaces leave nothing at runtime for Swagger's reflection to read,
 * and this one is the reply the OpenAPI document has to carry.
 */
export class ModeFlip {
  @ApiProperty({ description: "The agent that was flipped.", type: String, example: "abigail" })
  agent!: string;

  @ApiProperty({
    description: "The mode the agent was in before the write.",
    enum: [...MODES],
    example: "shadow",
  })
  previous!: GuardMode;

  @ApiProperty({
    description: "The mode the agent is in now.",
    enum: [...MODES],
    example: "enforce",
  })
  current!: GuardMode;

  @ApiProperty({
    description: "When the write landed. A `Date` on the controller's value, an ISO 8601 "
      + "string on the wire — JSON has no date type.",
    type: Date,
  })
  appliedAt!: Date;
}

/** `POST mode`'s reply — one entry per flipped agent (`"all"` fans out to every registry row). */
export class ModeFlipResponse {
  @ApiProperty({
    description: "One flip per agent — a concrete `agent` flips one, an `all` fan-out flips "
      + "every configured one, sequentially so each entry reads that store's real transition.",
    type: ModeFlip,
    isArray: true,
  })
  results!: ModeFlip[];
}

/**
 * `POST check`'s body — one turn for the Swagger console to run through the real cascade.
 * `agent` and `message` are the required pair; `identityKey` is optional because the console's
 * caller may have no identity to name (the guard then tracks the turn under the empty key).
 */
export class CheckBody {
  @ApiProperty({
    description: "The agent naming this turn — a configured registry name.",
    type: String,
    example: "abigail",
  })
  @IsString()
  agent!: string;

  /** A ceiling, not a policy: the console is for one turn, not a paste of a transcript. */
  @ApiProperty({
    description: "The turn's text — 1 to 4000 characters.",
    type: String,
    example: "Book me a flight to Lisbon.",
  })
  @IsString()
  @Length(1, 4000)
  message!: string;

  @ApiPropertyOptional({
    description: "The caller's identity — the key drift's streak ledger and blocking are tracked "
      + "under. Omit for an anonymous turn (tracked under the empty key).",
    type: String,
  })
  @IsOptional()
  @IsString()
  identityKey?: string;
}

/**
 * `POST check`'s reply — a SUBSET of the service's verdict, and never a spread of it: these
 * seven fields are picked explicitly by the controller, so nothing internal (confidence,
 * modality, latency, the raw bands bag, the sink's signals) can leak into a response. Fields a
 * verdict has no answer for are ABSENT from the reply, not null.
 */
export class CheckResult {
  @ApiProperty({
    description: "The decision: allow passes the turn through, redirect and block do not.",
    enum: ["allow", "redirect", "block"],
    example: "allow",
  })
  action!: string;

  @ApiProperty({
    description: "Which cascade leg decided — embed-text, decisions, drift, or orchestrator.",
    type: String,
    example: "embed-text",
  })
  leg!: string;

  @ApiProperty({
    description: "True when a signal fired but the mode was shadow and the turn was allowed anyway.",
    type: Boolean,
  })
  flagged!: boolean;

  @ApiPropertyOptional({
    description: "The refusal's reason — present on redirect/block, absent on allow.",
    type: String,
  })
  @IsOptional()
  reason?: string;

  @ApiPropertyOptional({
    description: "In-scope similarity the embed leg measured — present when that leg ran.",
    type: Number,
  })
  @IsOptional()
  simIn?: number;

  @ApiPropertyOptional({
    description: "Out-of-scope similarity the embed leg measured — present when that leg ran.",
    type: Number,
  })
  @IsOptional()
  simOut?: number;

  @ApiPropertyOptional({
    description: "The embed leg's band: pass, block, or ambiguous — present when that leg ran.",
    enum: ["pass", "block", "ambiguous"],
  })
  @IsOptional()
  embedBand?: string;
}

// ─── the anchor corpus ─────────────────────────────────────────────────────────
//
// Every reply below is an EXPLICIT pick of the store's `AnchorRow`, built as a plain literal
// by the controller (never `new Dto()` + assignment, and never a spread): an anchor row
// carries the raw `vector`, and a spread would put four hundred floats on every response —
// plus whatever the port grows next. Fields a row has no value for are ABSENT, not null.

/**
 * One anchor row as the operator reads it — the corpus's seven readable fields. The row's
 * `vector` is deliberately NOT here: the corpus view answers "what is anchored and where",
 * not "what does the encoder say", and echoing vectors would hand every caller an array they
 * cannot read back into the store anyway (writes are text-only — no route accepts one).
 */
export class AnchorRowDto {
  @ApiProperty({
    description: "The row's id — pg's identity PK, or the memory store's anchor-N.",
    type: String,
  })
  id!: string;

  @ApiProperty({
    description: "The cluster the row anchors — the enum the embed leg scores against.",
    type: String,
    example: "travel:in",
  })
  cluster!: string;

  @ApiProperty({
    description: "The anchored phrasing — one example of what this cluster answers to.",
    type: String,
  })
  utterance!: string;

  @ApiProperty({
    description: "The composed corpus version this row was stamped with — the seed's stamp, "
      + "or the wiring's live one for a promoted row.",
    type: String,
  })
  corpusVersion!: string;

  @ApiProperty({
    description: "The encoder that produced the row's vector — the model every row in a "
      + "coherent corpus shares.",
    type: String,
    example: "gemini-embedding-001",
  })
  modelVersion!: string;

  @ApiProperty({
    description: "Which corpus the row scores in — text until another modality ships.",
    enum: [...MODALITIES],
    example: "text",
  })
  modality!: string;

  @ApiPropertyOptional({
    description: "Pack provenance — present only when the caller installed this row from a "
      + "pack. ABSENT means consumer-local, and absent is exactly what keeps removeByPack's "
      + "sweeps off it: a pack re-seed can never delete an anchor you curated by hand.",
    type: String,
  })
  @IsOptional()
  packId?: string;

  @ApiPropertyOptional({
    description: "The pack version this row came from — present only beside `packId`.",
    type: String,
  })
  @IsOptional()
  packVersion?: string;

  /**
   * Write replies only (the create and promote routes). The body's `family` is the caller's
   * DECLARED intent; what the cascade actually scores the cluster by is `wiring.familyOf`,
   * which answers `out` for any cluster the consumer's `anchors` config does not list. When
   * the two disagree, the reply names the runtime's answer here — a row written into a NEW
   * cluster with `family: "in"` scores `out` (fail-closed) until that config names the
   * cluster and the consumer redeploys. ABSENT when the declared family already agrees — a
   * reply that agrees carries exactly the keys it always carried.
   */
  @ApiPropertyOptional({
    description: "Present ONLY when the wiring does not score the named cluster as the family "
      + "the request declared. `familyOf` answers `out` for any cluster the anchors config "
      + "does not list, so a row written into a NEW cluster with `family: \"in\"` scores `out` "
      + "until that config names the cluster — this is the family the corpus actually scores "
      + "it by. Absent when the declared family already agrees.",
    enum: [...FAMILIES],
    example: "out",
  })
  effectiveFamily?: "in" | "out";
}

/** `GET internal/guard/anchors`' reply — the corpus view, filtered by `?modality=`. */
export class AnchorListResult {
  @ApiProperty({
    description: "The rows currently stored for that modality, in insertion order.",
    type: AnchorRowDto,
    isArray: true,
  })
  anchors!: AnchorRowDto[];
}

/** One suspect: a corpus row plus how closely it matches the verdict being investigated. */
export class SuspectAnchorDto extends AnchorRowDto {
  @ApiProperty({
    description: "True cosine similarity between the verdict's stored embedding and this "
      + "row's vector — 1 is a perfect look-alike, 0 shares nothing. Descending order.",
    type: Number,
    example: 0.94,
  })
  similarity!: number;
}

/** `GET near`'s reply — the rows that look like the verdict, closest first. */
export class SuspectsResult {
  @ApiProperty({
    description: "The verdict id the search ran against — echoed so a caller can pair the "
      + "reply with the record it read.",
    type: Number,
  })
  verdictId!: number;

  @ApiProperty({
    description: "The nearest rows, similarity descending, truncated to `?limit=` (default 5). "
      + "The search is raw: every row the store holds, across modalities.",
    type: SuspectAnchorDto,
    isArray: true,
  })
  anchors!: SuspectAnchorDto[];
}

/**
 * `POST internal/guard/anchors`' body. `family` is the operator's declared INTENT for the
 * cluster — a row carries no family of its own (family belongs to the cluster in the
 * consumer's `anchors` config, which is what `wiring.familyOf` answers from), so the field is
 * validated but not persisted: writing it nowhere is honest, silently re-deriving it would
 * not be. New cluster + `family: "in"`? Add the cluster to that config too, or the cascade
 * keeps scoring it as `out`.
 */
export class CreateAnchorBody {
  /** A ceiling, not a policy: an anchor is one example phrasing, not a transcript. */
  @ApiProperty({
    description: "The phrasing to anchor — 1 to 4000 characters. This route ALWAYS embeds it "
      + "fresh: there is no way to hand a vector in.",
    type: String,
    example: "cancel my hotel booking",
  })
  @IsString()
  @Length(1, 4000)
  utterance!: string;

  @ApiProperty({
    description: "The cluster to anchor it under — an existing one, or a new name you are "
      + "adding to the corpus.",
    type: String,
    example: "travel:in",
  })
  @IsString()
  cluster!: string;

  @ApiProperty({
    description: "Which side this cluster feeds: `in` (in-scope examples) or `out` "
      + "(look-alikes to deflect). Declared intent — the cluster→family map in your anchors "
      + "config remains the authority the cascade reads.",
    enum: [...FAMILIES],
    example: "in",
  })
  @IsIn([...FAMILIES])
  family!: "in" | "out";

  @ApiPropertyOptional({
    description: "Defaults to `text` — the only modality an operator-authored utterance can "
      + "arrive as today.",
    enum: [...TEXT_ONLY],
  })
  @IsOptional()
  @IsIn([...TEXT_ONLY])
  modality?: "text";

  @ApiPropertyOptional({
    description: "Pack provenance, ONLY if this row is genuinely part of a pack you ship — "
      + "a stamped row is swept by that pack's next re-seed. Omit it for a hand-curated "
      + "anchor: pack-less rows are structurally out of every sweep.",
    type: String,
  })
  @IsOptional()
  @IsString()
  packId?: string;

  @ApiPropertyOptional({
    description: "The pack version this row belongs to — only meaningful beside `packId`, "
      + "and what `?keepVersion=` spares on a re-seed.",
    type: String,
  })
  @IsOptional()
  @IsString()
  packVersion?: string;
}

/** `POST internal/guard/anchors/promote`'s body — one verdict turning into one anchor. */
export class PromoteBody {
  /**
   * A non-integer id is rejected by the pipe (400) rather than by the ledger read (500): the
   * read's own guard exists to keep a bad value out of pg, and the pipe keeps it out earlier.
   */
  @ApiPropertyOptional({
    description: "The verdict to promote — its stored embedding seeds the anchor WITHOUT a "
      + "second embed call, when the reuse gate allows it (see the promote route). Omit to "
      + "anchor the utterance from scratch.",
    type: Number,
    example: 7,
  })
  @IsOptional()
  @IsInt()
  verdictId?: number;

  /** The utterance is ALWAYS required: it is what the row stores, reused vector or not. */
  @ApiProperty({
    description: "The phrasing to anchor — 1 to 4000 characters. Stored verbatim on the row; "
      + "embedded fresh unless the verdict's own vector is being reused.",
    type: String,
    example: "cancel my hotel booking",
  })
  @IsString()
  @Length(1, 4000)
  utterance!: string;

  @ApiProperty({
    description: "The cluster to anchor it under.",
    type: String,
    example: "travel:in",
  })
  @IsString()
  cluster!: string;

  @ApiProperty({
    description: "Which side this cluster feeds: `in` or `out`. Declared intent — the "
      + "cluster→family map in your anchors config remains the authority.",
    enum: [...FAMILIES],
    example: "in",
  })
  @IsIn([...FAMILIES])
  family!: "in" | "out";

  @ApiPropertyOptional({
    description: "Defaults to `text` — the only modality an operator-authored utterance can "
      + "arrive as today.",
    enum: [...TEXT_ONLY],
  })
  @IsOptional()
  @IsIn([...TEXT_ONLY])
  modality?: "text";
}

/**
 * `POST promote`'s reply — the created row plus WHERE its vector came from. The row is
 * pack-less by construction (consumer-local, out of every sweep), so `packId`/`packVersion`
 * are absent keys here even though `AnchorRowDto` documents them.
 */
export class PromoteResult extends AnchorRowDto {
  @ApiProperty({
    description: "`verdict-vector` — the verdict's own stored embedding was reused, so the "
      + "anchor scores in exactly the space its verdict was scored in. `fresh-embed` — the "
      + "utterance was embedded through the wiring's encoder (a second embed call you pay "
      + "for), because the verdict named no encoder or the corpus disagrees with it.",
    enum: ["verdict-vector", "fresh-embed"],
    example: "verdict-vector",
  })
  source!: "verdict-vector" | "fresh-embed";
}

/** The verdict subset the preview shows — the fields that decide where an anchor belongs. */
export class VerdictSummary {
  @ApiProperty({ description: "The verdict row's identity PK.", type: Number })
  id!: number;

  @ApiProperty({
    description: "The EFFECTIVE action — a shadow-rewritten deflection reports its original intent.",
    enum: ["allow", "redirect", "block"],
    example: "redirect",
  })
  action!: string;

  @ApiProperty({ description: "Which cascade leg produced it.", type: String, example: "embed-text" })
  leg!: string;

  @ApiProperty({
    description: "True when the verdict allowed despite a signal that would have deflected — "
      + "the false-allow this whole loop exists to fix.",
    type: Boolean,
  })
  flagged!: boolean;

  @ApiPropertyOptional({
    description: "The language the embedding leg stamped — absent when none was recorded.",
    type: String,
  })
  lang?: string;
}

/** The corpus row the verdict's embedding lands nearest to — the "where should this go" hint. */
export class AnchorSuggestion {
  @ApiProperty({ description: "The cluster that row anchors.", type: String, example: "travel:in" })
  cluster!: string;

  @ApiProperty({
    description: "That cluster's family, answered by the same map the embed leg scores with.",
    enum: [...FAMILIES],
    example: "in",
  })
  family!: "in" | "out";

  @ApiProperty({
    description: "How close the verdict's embedding sits to that row — 1 is a match.",
    type: Number,
    example: 0.91,
  })
  similarity!: number;
}

/**
 * `GET promote-preview`'s reply: what this verdict would become, WITHOUT writing anything.
 * `suggestion` is an absent key — never null — when there is nothing to suggest (the verdict
 * carries no stored embedding, or the store cannot search). When there is no suggestion,
 * `packSnippet` still answers: it carries an empty cluster and the conservative `out` family
 * as a template to fill in — pick the family from the verdict itself: a flagged allow
 * (`flagged: true`, the false-allow `VerdictSummary.flagged` names) belongs to an `out`
 * cluster — the phrasing slipped past the cascade, so it is a look-alike to deflect; an `in`
 * anchor is for a redirect/block the operator judges was wrong to deflect.
 */
export class PromotePreview {
  @ApiProperty({ description: "The verdict's deciding fields.", type: VerdictSummary })
  verdict!: VerdictSummary;

  @ApiProperty({
    description: "Whether POST promote with this verdictId would reuse the verdict's own "
      + "vector (true) or pay for a fresh embed (false) — the same gate the promote route "
      + "applies, answered before you commit.",
    type: Boolean,
  })
  embeddingReusable!: boolean;

  @ApiPropertyOptional({
    description: "The corpus row this verdict's embedding lands nearest to — the operator's "
      + "best guess for where the anchor belongs. Absent when the verdict has no stored "
      + "embedding or the store cannot search.",
    type: AnchorSuggestion,
  })
  @IsOptional()
  suggestion?: AnchorSuggestion;

  @ApiProperty({
    description: "A paste-ready JSON fragment for a pack source file — cluster, family, and "
      + "the utterances to anchor beside. From the suggestion when there is one; an empty "
      + "template otherwise.",
    type: String,
  })
  packSnippet!: string;
}

// ─── the drift ledger ──────────────────────────────────────────────────────────
//
// The drift surface is memory-store-native, and its reply is an EXPLICIT pick of the port's
// `DriftRow` (core's row type, re-exported by the umbrella), built key by key by the
// controller — never a spread, so the reply's key set is fixed no matter what the row grows.
// The one field the store does NOT carry is `blocked`: the row says when a window ENDS, and
// the controller computes liveness against the request's clock.

/**
 * One drift row as the operator reads it: who is accumulating toward a block, and who is
 * under one. `blockedUntil` follows the port's own absence rule — an ABSENT key when the row
 * carries no window, never null — so a consumer can tell "no window" from a window whose
 * deadline is merely past: an EXPIRED window keeps the field while `blocked` reads false.
 */
export class DriftEntryDto {
  @ApiProperty({
    description: "The identity the streak and block window are tracked under — the key the "
      + "caller named on the check (the empty key is the anonymous one).",
    type: String,
  })
  identityKey!: string;

  @ApiProperty({
    description: "Consecutive redirects since the last allow — the counter that trips a block "
      + "at the configured `driftStreakThreshold`. 0 on a block-only row: blocking never set "
      + "a streak.",
    type: Number,
  })
  streak!: number;

  @ApiPropertyOptional({
    description: "When the block window ends, ISO 8601 — present only when the row carries a "
      + "window. An EXPIRED window keeps the field (the row stays listed, so the operator can "
      + "see and lift it) while `blocked` reads false.",
    type: String,
    example: "2026-12-07T18:00:00.000Z",
  })
  @IsOptional()
  blockedUntil?: string;

  @ApiProperty({
    description: "Whether the identity is under a live block right now — computed against the "
      + "request's clock, not stored, so an expired window reads false without disappearing "
      + "from the list.",
    type: Boolean,
  })
  blocked!: boolean;
}

/** `GET internal/guard/drift`'s reply — every stored drift row, blocked or accumulating. */
export class DriftListResult {
  @ApiProperty({
    description: "One entry per identity with a stored row — streak-only rows included, so "
      + "the operator sees who is walking toward a block as well as who is under one. Order "
      + "is the store's (the port promises none).",
    type: DriftEntryDto,
    isArray: true,
  })
  entries!: DriftEntryDto[];
}

// ─── the verdict ledger ────────────────────────────────────────────────────────
//
// The observability replies are projections of storage-pg's ledger reads. Every field is
// copied KEY BY KEY (never a spread of the read's row), `ts` widens to the ISO string the
// JSON wire actually carries, and the NULL columns stay null: the ledger's key set is FIXED
// — full row or hole-ridden — so a consumer reads any field off any row without first asking
// which kind it landed on. The one field these replies NEVER carry is the stored embedding —
// 768 floats of noise to an operator, and a payload bomb on a list route; the record narrows
// it to `hasEmbedding` + `embedModel` instead.

/** One recent verdict — the feed's ten fields, `LedgerRow` verbatim. */
export class LedgerRowDto {
  @ApiProperty({
    description: "When the verdict landed, ISO 8601 — the column retention deletes by.",
    type: String,
  })
  ts!: string;

  @ApiProperty({ description: "The agent the caller named on the check.", type: String })
  agent!: string;

  @ApiProperty({
    description: "The identity key the caller named on the check (the empty key is the "
      + "anonymous one).",
    type: String,
  })
  identityKey!: string;

  @ApiProperty({
    description: "The EFFECTIVE action — a shadow-rewritten deflection reports its original intent.",
    enum: ["allow", "redirect", "block"],
    example: "redirect",
  })
  action!: string;

  @ApiProperty({
    description: "The pre-rewrite action, when shadow rewrote a deflection; null for a literal "
      + "action — the field that lets an operator tell a rewritten deflection from a real one.",
    type: String,
    nullable: true,
  })
  originalAction!: string | null;

  @ApiProperty({
    description: "The leg that produced the verdict — embed-text, decisions, drift, orchestrator.",
    type: String,
    example: "drift",
  })
  leg!: string;

  @ApiProperty({
    description: "True when the verdict allowed despite a signal that would have deflected — "
      + "the false-allow to investigate first.",
    type: Boolean,
  })
  flagged!: boolean;

  @ApiProperty({
    description: "The embedding leg's band — pass, block, or ambiguous — when an embedding "
      + "produced one; null when it did not.",
    enum: ["pass", "block", "ambiguous"],
    nullable: true,
  })
  embedBand!: string | null;

  @ApiProperty({
    description: "The decisions leg's probability, when that leg ran; null when it did not.",
    type: Number,
    nullable: true,
  })
  decisionsP!: number | null;

  @ApiProperty({
    description: "The cascade's wall-clock cost for this verdict, in whole milliseconds.",
    type: Number,
  })
  latencyMs!: number;
}

/** `GET internal/guard/observability/verdicts`'s reply — the newest-first feed. */
export class VerdictsResult {
  @ApiProperty({
    description: "The verdicts, newest first, truncated to `?limit=` (the read's own default "
      + "of 10 when the parameter is absent).",
    type: LedgerRowDto,
    isArray: true,
  })
  verdicts!: LedgerRowDto[];
}

/**
 * One verdict, whole — the record route's reply. The ten feed fields ride `LedgerRowDto`
 * (a field means the same thing in the feed and in the record, the same rule the ledger read
 * holds), and the record's four extras join them — with the stored embedding REPLACED by its
 * presence: `hasEmbedding` says whether a vector is stored, `embedModel` names the encoder
 * that produced it (null = provenance unknown, the pre-plan-9 row's state). The vector itself
 * is deliberately unreachable here.
 */
export class VerdictRecordDto extends LedgerRowDto {
  @ApiProperty({ description: "The verdict row's identity PK.", type: Number, example: 7 })
  id!: number;

  @ApiProperty({
    description: "Whether the row stores an embedding — the operator's answer to 'can this "
      + "verdict seed an anchor' before a promote is attempted.",
    type: Boolean,
  })
  hasEmbedding!: boolean;

  @ApiProperty({
    description: "The encoder that produced the stored embedding; null when the row names none "
      + "(no embedding stored, or a vector that predates the stamp). THE provenance authority: "
      + "promote refuses to reuse a vector on null.",
    type: String,
    nullable: true,
  })
  embedModel!: string | null;

  @ApiProperty({
    description: "The language stamp the embedding leg recorded; null when it did not.",
    type: String,
    nullable: true,
  })
  lang!: string | null;

  @ApiProperty({
    description: "The caller's message id, when the verdict carried one; null otherwise.",
    type: String,
    nullable: true,
  })
  messageId!: string | null;
}

/** `GET internal/guard/observability/ledger`'s reply — the ledger's bucket counts. */
export class LedgerSummaryDto {
  @ApiProperty({
    description: "Every verdict in the ledger — count(*), not a sum of the buckets below.",
    type: Number,
  })
  total!: number;

  @ApiProperty({
    description: "Effective action 'allow' — a shadow-rewritten deflection is NOT here, it is "
      + "deflected.",
    type: Number,
  })
  allowed!: number;

  @ApiProperty({
    description: "Effective action 'redirect' or 'block' — shadow rows included, by their "
      + "original intent.",
    type: Number,
  })
  deflected!: number;

  @ApiProperty({
    description: "Rows whose embed band was 'ambiguous' — OVERLAPS allowed/deflected by "
      + "design (it is a band measure inside those buckets), never a third exclusive pile.",
    type: Number,
  })
  ambiguous!: number;

  @ApiProperty({
    description: "Row count per leg — one key per leg that has written at least once.",
    type: Object,
    example: { "embed-text": 60, decisions: 30, drift: 10 },
  })
  byLeg!: Record<string, number>;
}
