import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { IsIn, IsOptional, IsString, Length } from "class-validator";
// GuardMode is a type-only import from the umbrella, same rule as service.ts: the emitted
// .d.ts references only what this package declares (the umbrella plus the peers below).
import type { GuardMode } from "@triptip-org/asguard";

/**
 * The three modes an agent can sit in, spelled out for `@IsIn`/Swagger: the umbrella's
 * `GuardMode` is a type-only import, so it is not a value the runtime can validate against.
 */
const MODES = ["shadow", "enforce", "disabled"] as const;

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
