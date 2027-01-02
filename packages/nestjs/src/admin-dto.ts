import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import {
  IsArray,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Max,
  Min,
  ValidateNested,
} from "class-validator";
// GuardMode is a type-only import from the umbrella, same rule as service.ts: the emitted
// .d.ts references only what this package declares.
import type { GuardMode } from "@asguardjs/asguard";
import type { ThresholdSource } from "./service";

/** The three modes, spelled out for `@IsIn`/Swagger: `GuardMode` is type-only, not a runtime value. */
const MODES = ["shadow", "enforce", "disabled"] as const;

/** The two anchor families. A row carries no family — that belongs to its CLUSTER, answered at
 * runtime by `wiring.familyOf` — but an operator naming a new cluster has to declare a side. */
export const FAMILIES = ["in", "out"] as const;

/** The modalities the port knows, for the list route's `?modality=` filter. The bodies accept
 * `text` alone, but a consumer may seed other rows and the operator's view has to reach them. */
export const MODALITIES = ["text", "image", "pdf", "audio", "video"] as const;

/** The one modality an operator-authored utterance may arrive as — no route accepts a vector,
 * so no route accepts an image either. */
const TEXT_ONLY = ["text"] as const;

/** `POST mode`'s body. A class, not an interface: interfaces leave nothing at runtime for
 * Swagger's reflection or the `ValidationPipe` to read. */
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

/** One flip, as `POST mode` reports it — a class so Swagger's reflection can read the reply. */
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

/** One file part of a `POST check` turn. Shape only — the adapters own the real validation
 * (`data` XOR `uri`, mime sanity, `kind` matching the turn's modality all fail loud there). */
export class AttachmentDto {
  @ApiProperty({
    description: "The part's file type — the turn's `modality` must name it.",
    enum: ["image", "pdf", "audio", "video"],
    example: "image",
  })
  @IsIn(["image", "pdf", "audio", "video"])
  kind!: "image" | "pdf" | "audio" | "video";

  @ApiProperty({ description: "The file's MIME type, e.g. image/png.", type: String, example: "image/png" })
  @IsString()
  mimeType!: string;

  @ApiPropertyOptional({
    description: "The file's base64 bytes. Exactly one of `data`/`uri` is required — the "
      + "adapter rejects a body with both or neither. Shape only: Nest/Express's default ~100 KB "
      + "JSON body limit rejects most real images at the parser, before any adapter validation — "
      + "raising it is a deployment concern (see the README).",
    type: String,
  })
  @IsOptional()
  @IsString()
  data?: string;

  @ApiPropertyOptional({
    description: "A `gs://` or `https://` location, when the bytes live in storage you already hold.",
    type: String,
  })
  @IsOptional()
  @IsString()
  uri?: string;
}

/** `POST check`'s body — one turn for the Swagger console to run through the real cascade.
 * `identityKey` is optional: the console's caller may have none (tracked under the empty key).
 * `modality`/`attachments` are the additive file-turn fields: a console turn may caption a file
 * (modality + attachment + text), while `message` stays required — a file-only turn has no
 * console text to show, and an entirely empty body must stay a rejection. */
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

  @ApiPropertyOptional({
    description: "The turn's modality — default `text`. A non-text turn carries `attachments` "
      + "whose kinds match it, and routes to the legs that declare the modality.",
    enum: [...MODALITIES],
    example: "text",
  })
  @IsOptional()
  @IsIn([...MODALITIES])
  modality?: (typeof MODALITIES)[number];

  @ApiPropertyOptional({
    description: "The turn's file parts — shape only; the pipe does not cross-check them. A "
      + "non-`text` turn is expected to carry parts whose `kind` matches `modality`, and the "
      + "judge adapter rejects a turn whose parts contradict its declaration.",
    type: AttachmentDto,
    isArray: true,
  })
  @IsOptional()
  @IsArray()
  // `@Type` is what lets the pipe turn each plain part into the DTO and let the validator
  // descend into it — without it the nested fields are unknown and the console rejects them
  @ValidateNested({ each: true })
  @Type(() => AttachmentDto)
  attachments?: AttachmentDto[];
}

/** `POST check`'s reply — an explicit seven-field pick of the verdict, never a spread, so
 * nothing internal leaks. Fields a verdict has no answer for are absent, not null. */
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

// The anchor corpus. Every reply is an explicit pick of the store's row, built as a plain
// literal — never `new Dto()` + assignment (ES2022 fields would put every declared key on the
// object), and never a spread (the row's raw `vector`, plus whatever the port grows next).

/** One anchor row as the operator reads it: the readable fields, never the `vector`. */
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

  /** Write replies only. Present ONLY when the wiring does not score the named cluster as the
   * family the request declared (an unknown cluster scores `out`); key-absent when they agree. */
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

/** `POST internal/guard/anchors`' body. `family` is declared intent for the CLUSTER, validated
 * but not persisted — the anchors config remains what `wiring.familyOf` answers from. */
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
  /** A non-integer id dies at the pipe (400), before the ledger read's own guard (500). */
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

/** `POST promote`'s reply — the created row plus `source`. Pack-less by construction: a
 * promoted row is consumer-local, out of every pack re-seed's sweep. */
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

/** `GET promote-preview`'s reply — what this verdict would become, nothing written. `suggestion`
 * is an absent key (never null) when there is nothing to suggest; `packSnippet` always answers,
 * with an empty template when there is no suggestion to fill it from. */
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

// The drift ledger — memory-store-native. The reply is an explicit pick of the port's
// `DriftRow`, key by key, so the key set is fixed no matter what the row grows. `blocked` is
// computed here: the row says only when a window ENDS, and liveness is read against the clock.

/** One drift row as the operator reads it. `blockedUntil` is absent (never null) when the row
 * carries no window, so "no window" stays distinguishable from an expired one: an EXPIRED
 * window keeps the field while `blocked` reads false. */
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

// The verdict ledger — projections of storage-pg's ledger reads. Fields are copied KEY BY KEY
// (never a spread), `ts` widens to the ISO string the wire carries, NULL columns stay null.
// The stored embedding never serializes: the record narrows it to `hasEmbedding` + `embedModel`.

/** One recent verdict — the DTO deliberately exposes the PRE-v2 twelve `LedgerRow` fields: the
 *  columns decisions-v2 added (`modality`, `confidence`, `decisionsBand`, `v2P`, `v2Band`) are
 *  calibration plumbing, not operator surface. The feed's mapping below picks keys, never spreads
 *  `LedgerRow`, so widening that type adds nothing here. */
export class LedgerRowDto {
  @ApiProperty({ description: "The verdict row's identity PK.", type: Number, example: 7 })
  id!: number;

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

  @ApiProperty({
    description: "The chat session the verdict came from — the id an operator deep-links back "
      + "to the conversation from. Null when the write carried no session or the row predates "
      + "the column.",
    type: String,
    nullable: true,
  })
  sessionId!: string | null;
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

/** One verdict, whole — the record route's reply: the twelve feed fields plus hasEmbedding,
 * embedModel, lang and messageId. The vector itself is deliberately unreachable here. */
export class VerdictRecordDto extends LedgerRowDto {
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

  @ApiProperty({
    description: "Verdicts that exist only because the guard could not evaluate — a port was "
      + "down, timed out, or answered garbage. Overlaps allowed and deflected: a fail-closed "
      + "turn is counted in both. This is the number that says how much protection was actually "
      + "delivered, as opposed to how many verdicts were written.",
    type: Number,
  })
  failedOpen!: number;

  @ApiProperty({
    description: "The embed-band distribution per modality. A nonzero block count on a "
      + "non-text modality is a false deflection waiting to be found — the thresholds were "
      + "fitted on typed messages, and never saw a caption.",
    required: false,
    nullable: true,
  })
  byModality!: Record<string, ModalityBandsDto>;
}

/** One modality's slice of the ledger: how its verdicts banded, and how many went unexamined. */
export class ModalityBandsDto {
  @ApiProperty({ description: "Every verdict the ledger holds for this modality.", type: Number })
  total!: number;

  @ApiProperty({ description: "embed_band = 'pass'.", type: Number })
  embedPass!: number;

  @ApiProperty({ description: "embed_band = 'ambiguous'.", type: Number })
  embedAmbiguous!: number;

  @ApiProperty({ description: "embed_band = 'block'.", type: Number })
  embedBlock!: number;

  @ApiProperty({ description: "Verdicts for this modality that failed open.", type: Number })
  failedOpen!: number;
}

// The judge-bands surface. The service's own types (`ThresholdView`, `ThresholdFlip`,
// `StoredThreshold`) are the shapes; these classes exist so the `ValidationPipe` and Swagger's
// reflection have runtime readers, and so the wire widens `updatedAt` to the ISO string JSON
// carries. Mappings out of the service are explicit picks — never a spread — built in the
// controller (thresholds-admin-controller.ts), not here: a DTO file declares shapes, a
// controller does the copying.

/** `POST internal/guard/thresholds`'s body. */
export class ThresholdsBody {
  /** `"all"` is reserved here exactly as it is on `SetModeBody`: an agent registered under that
   * exact name is unreachable for pins — the literal always means the fan-out. */
  @ApiProperty({
    description: 'The agent to pin — a configured registry name, or "all" for every configured '
      + "one. The registry fan-out is the service's: an unknown agent is a loud refusal there.",
    type: String,
    example: "abigail",
  })
  @IsString()
  agent!: string | "all";

  @ApiProperty({
    description: "The judge score at or above which a turn reads clearly in scope — allowed "
      + "outright. Within [0, 1], and strictly above `llmBlock`: the span between the two is the "
      + "uncertain middle, allowed but flagged for review.",
    type: Number,
    example: 0.9,
    // Stated here, not only in the pipe's `@Min`/`@Max`: the served JSON Schema is the one
    // bounds statement a client that never reads this source file can see. Swagger carries
    // these as top-level property keys — a nested `schema:` bag would emit as a stray key.
    minimum: 0,
    maximum: 1,
  })
  @IsNumber()
  @Min(0)
  @Max(1)
  llmAllow!: number;

  @ApiProperty({
    description: "The judge score at or below which a turn reads clearly out of scope — "
      + "deflected. Within [0, 1], and strictly below `llmAllow`.",
    type: Number,
    example: 0.35,
    minimum: 0,
    maximum: 1,
  })
  @IsNumber()
  @Min(0)
  @Max(1)
  llmBlock!: number;
}

/** One band pair, as `previous`/`current` carry it — the two numbers a pin is about. */
export class ThresholdBandsDto {
  @ApiProperty({ description: "The allow band — see POST's body for the rule it must satisfy.", type: Number })
  llmAllow!: number;

  @ApiProperty({ description: "The block band — see POST's body for the rule it must satisfy.", type: Number })
  llmBlock!: number;
}

/** One flip, as `POST thresholds` reports it — the pair the agent was banding with, and the
 * pair it is banding on now. */
export class ThresholdFlipDto {
  @ApiProperty({ description: "The agent that was pinned.", type: String, example: "abigail" })
  agent!: string;

  @ApiProperty({
    description: "The pair the agent banded with just before its write — the config layer's on "
      + "a first pin, the stored one on a re-pin.",
    type: ThresholdBandsDto,
  })
  previous!: ThresholdBandsDto;

  @ApiProperty({ description: "The pair the agent bands on now.", type: ThresholdBandsDto })
  current!: ThresholdBandsDto;
}

/** `POST thresholds`' reply — one entry per written agent, in the order they were written. */
export class ThresholdFlipResponse {
  @ApiProperty({
    description: "A concrete `agent` writes one; `\"all\"` fans out over every configured one, "
      + "sequentially — and NOT transactionally: a failure part-way through leaves the earlier "
      + "agents written, and the entries present in this array are exactly the ones that did "
      + "happen. The pair is validated once for the whole fan-out BEFORE any write, so a "
      + "refused body writes nothing at all.",
    type: ThresholdFlipDto,
    isArray: true,
  })
  results!: ThresholdFlipDto[];
}

/** `GET internal/guard/thresholds/:agent`'s reply — the pair the agent's judge is ACTUALLY
 * banding on, plus the layer that supplied it. */
export class ThresholdViewDto {
  @ApiProperty({ description: "The agent the pair answers for — echoed, so a caller can pair "
    + "the reply with the name it asked about.", type: String })
  agent!: string;

  @ApiProperty({ description: "The allow band in force for this agent's judge.", type: Number })
  llmAllow!: number;

  @ApiProperty({ description: "The block band in force for this agent's judge.", type: Number })
  llmBlock!: number;

  @ApiProperty({
    description: "Which layer supplied the pair: `stored` — a row pinned through POST, the "
      + "cascade bands on it directly; `constructor` — a `thresholdsByAgent` entry carrying "
      + "`llmAllow`, in force until a row is pinned over it; `default` — the composed config's "
      + "globals. The VALUES are always the effective pair either way. A set made through this "
      + "API always agrees with what `check()` bands on, because it drops the cascade's cached "
      + "pair as it writes; an external table write can lead the cascade by up to the two-minute "
      + "cache window, and a store outage bands the cascade on config while this read still "
      + "reports the stored pair.",
    enum: ["stored", "constructor", "default"],
    example: "stored",
  })
  source!: ThresholdSource;
}

/** One row of `GET internal/guard/thresholds` — a pinned agent's bands, with its write time
 * where the store tracks one. */
export class StoredThresholdDto {
  @ApiProperty({ description: "The agent this row pins.", type: String, example: "abigail" })
  agent!: string;

  @ApiProperty({ description: "The pinned allow band.", type: Number })
  llmAllow!: number;

  @ApiProperty({ description: "The pinned block band.", type: Number })
  llmBlock!: number;

  @ApiPropertyOptional({
    description: "When the row was last changed, ISO 8601 — present only where the store tracks "
      + "a write time (pg). A memory store names no Date at all, so the field is absent there, "
      + "never null.",
    type: String,
    example: "2026-12-28T18:00:00.000Z",
  })
  updatedAt?: string;
}

/** `GET internal/guard/thresholds`' reply — every pinned row, registry-blind. */
export class StoredThresholdsResult {
  @ApiProperty({
    description: "One row per pinned agent, in the store's order (the port promises none). The "
      + "listing is registry-blind on purpose: an override whose agent left the registry stays "
      + "listed here, so an orphan is discoverable rather than silently in force.",
    type: StoredThresholdDto,
    isArray: true,
  })
  thresholds!: StoredThresholdDto[];
}
