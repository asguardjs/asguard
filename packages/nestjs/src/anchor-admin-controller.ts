import {
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Param,
  Post,
  Query,
  UsePipes,
  ValidationPipe,
} from "@nestjs/common";
import {
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
} from "@nestjs/swagger";
// From the umbrella, not core — same rule as service.ts: the emitted .d.ts must reference only
// this package's declared dependencies.
import type { PgDeps } from "@triptip-org/asguard";
// These two read functions come from storage-pg, not the umbrella: the umbrella root is
// deliberately pg-stack-free, and a root re-export would drag `pg` into every import of it.
import { corpusModelVersions, getVerdict, type VerdictRecord } from "@triptip-org/asguard-storage-pg";
import {
  AnchorListResult,
  AnchorRowDto,
  MODALITIES,
  PromoteBody,
  PromotePreview,
  PromoteResult,
  SuspectAnchorDto,
  SuspectsResult,
  CreateAnchorBody,
  VerdictSummary,
} from "./admin-dto";
import { AdminRequiresPgError, type AsguardAdminContext } from "./admin-context";
import { ASGUARD_ADMIN } from "./tokens";

/** Per-route, never `useGlobalPipes` — identical to `admin-controller.ts`'s pipe. */
const BODY_PIPE = new ValidationPipe({
  whitelist: true, // strip what no DTO property asked for — the response-shape rule, on the way in
  forbidNonWhitelisted: true, // and reject rather than silently drop: a typo'd field is a bug
  transform: true, // the handler sees the DTO class instance, not a bare body object
});

/** Where a promoted anchor's vector came from. */
type PromoteSource = "verdict-vector" | "fresh-embed";

/** The verdict a promote may seed from: the stored vector, plus the encoder that produced it. */
interface ReusableEmbedding {
  vector: Float32Array;
  /** The verdict's own `embed_model` stamp — what the created row carries as `modelVersion`. */
  modelVersion: string;
}

/** The anchor-corpus operator surface: CRUD, the suspect search, and the verdict→anchor loop.
 * Not registered by `AsguardModule` — the consumer mounts it behind their own auth. Writes are
 * text-only, provenance is opt-in, and pg-less boots throw rather than answer. */
@Controller("internal/guard/anchors")
@ApiTags("anchors")
export class AnchorAdminController {
  constructor(@Inject(ASGUARD_ADMIN) private readonly admin: AsguardAdminContext) {}

  /** The corpus view: every stored row for one modality, in insertion order. */
  @Get()
  // The marks are openapi.ts's document inlet; the schemas spell what the route parses, not
  // what the query string carries.
  @ApiQuery({
    name: "modality",
    required: false,
    description: "Which corpus to read. Absent means `text` — the corpus today is text-only.",
    schema: { type: "string", enum: [...MODALITIES] },
  })
  @ApiOkResponse({
    description: "The rows stored for that modality, in insertion order.",
    type: AnchorListResult,
  })
  async list(@Query("modality") modality?: string): Promise<AnchorListResult> {
    const rows = await this.admin.stores.anchorStore.load(assertModality(modality));
    return { anchors: rows.map(toAnchorRow) };
  }

  /** The suspect search: which of MY anchors does this verdict's embedding look like? pg-only,
   * raw across modalities, `anchorFilter` untouched. */
  @Get("near")
  @ApiQuery({
    name: "verdictId",
    required: true,
    description: "The verdict row to score the corpus against — an integer id from the ledger "
      + "(GET observability/verdicts lists the live ones).",
    schema: { type: "integer" },
  })
  @ApiQuery({
    name: "limit",
    required: false,
    description: "How many suspects to answer with. Absent leaves the port's own default (5).",
    schema: { type: "integer", minimum: 0 },
  })
  @ApiOkResponse({
    description: "The nearest rows, similarity descending — every row the store holds, "
      + "across modalities, `anchorFilter` untouched.",
    type: SuspectsResult,
  })
  async near(@Query() query: { verdictId?: string; limit?: string }): Promise<SuspectsResult> {
    const id = assertVerdictIdParam(query.verdictId, "near");
    const verdict = await this.readVerdict(id, "near");
    if (verdict.embedding === undefined) {
      throw new Error(
        `asguard: verdict ${verdict.id} carries no stored embedding — nothing to score the `
          + `corpus against (a pre-plan-9 row, or an embedding leg that never ran)`,
      );
    }
    // Unsupported `nearest` is LOUD here, unlike the preview: this route exists to search.
    const store = this.admin.stores.anchorStore;
    const search = store.nearest;
    if (search === undefined) {
      throw new Error(
        `asguard: the anchor store behind this boot implements no nearest() search — the `
          + `suspect search needs a store that ranks rows by cosine`,
      );
    }
    // `.call(store, …)`: a method pulled off its object loses its receiver, and every store's
    // search reads its rows through `this`.
    const suspects = await search.call(store, verdict.embedding.vector, {
      limit: assertLimit(query.limit),
    });
    return { verdictId: verdict.id, anchors: suspects.map(toSuspect) };
  }

  /** Add one hand-curated anchor. Embedded FRESH through the wiring's encoder — the only
   * sanctioned write-path embed outside the cascade — so the row carries the corpus's encoder
   * and the wiring's live corpus version. */
  @Post()
  @UsePipes(BODY_PIPE)
  @ApiCreatedResponse({
    description: "The created row, cut to its seven readable fields — never the vector. When "
      + "the declared `family` disagrees with what the wiring scores the cluster by, the reply "
      + "also carries `effectiveFamily` — the runtime's answer (an unknown cluster scores "
      + "`out`).",
    type: AnchorRowDto,
  })
  async create(@Body() body: CreateAnchorBody): Promise<AnchorRowDto> {
    const row = await this.upsert(body, await this.embedFresh(body.utterance, body.modality));
    const reply = toAnchorRow(row);
    const effectiveFamily = this.admin.wiring.familyOf(body.cluster);
    if (effectiveFamily !== body.family) reply.effectiveFamily = effectiveFamily;
    return reply;
  }

  /** Turn one verdict into one anchor — the loop the whole surface exists for. With a
   * `verdictId` the reuse gate decides where the vector comes from; live within
   * `modeCacheTtlMs` (~15s), no restart. */
  @Post("promote")
  @ApiOperation({
    description:
      "Promotes an utterance into the anchor corpus. With `verdictId`, the verdict's own "
        + "stored embedding is reused when it is trustworthy (its `embed_model` is known and "
        + "the corpus carries no other encoder) — otherwise the utterance is embedded fresh "
        + "through the wiring's encoder, and the reply says which happened via `source`. The "
        + "created row is consumer-local (no pack provenance, so no pack re-seed can sweep it) "
        + "and is live within `modeCacheTtlMs` (~15s); no restart.",
  })
  @UsePipes(BODY_PIPE)
  @ApiCreatedResponse({
    description: "The created row plus `source` — where its vector came from (the verdict's "
      + "own embedding, or a fresh embed through the wiring's encoder). When the declared "
      + "`family` disagrees with what the wiring scores the cluster by, the reply also carries "
      + "`effectiveFamily` — the runtime's answer (an unknown cluster scores `out`).",
    type: PromoteResult,
  })
  async promote(@Body() body: PromoteBody): Promise<PromoteResult> {
    const reused =
      body.verdictId === undefined
        ? undefined
        : await this.reusable(await this.readVerdict(body.verdictId, "promote"), "promote");
    const embedding: ReusableEmbedding =
      reused ?? (await this.embedFresh(body.utterance, body.modality));
    const source: PromoteSource = reused === undefined ? "fresh-embed" : "verdict-vector";
    // NO packId/packVersion — a promoted anchor is consumer-local, out of every re-seed sweep.
    // The one conditional key allowed past that rule is `effectiveFamily`, when the declared
    // `family` disagrees with what `wiring.familyOf` scores; key-absent when they agree.
    const created = await this.upsert(body, embedding);
    const effectiveFamily = this.admin.wiring.familyOf(body.cluster);
    const result: PromoteResult = {
      id: created.id,
      cluster: created.cluster,
      utterance: created.utterance,
      corpusVersion: created.corpusVersion,
      modelVersion: created.modelVersion,
      modality: created.modality,
      source,
      ...(effectiveFamily === body.family ? {} : { effectiveFamily }),
    };
    return result;
  }

  /** The dry run for `promote`: the verdict's fields, whether its vector would be reused, the
   * nearest corpus row, and the pack-source fragment to paste. Reads only. */
  @Get("promote-preview")
  @ApiQuery({
    name: "verdictId",
    required: true,
    description: "The verdict row to preview — an integer id from the ledger.",
    schema: { type: "integer" },
  })
  @ApiOkResponse({
    description: "The verdict's deciding fields, whether its vector would be reused, the "
      + "nearest corpus row, and the pack-source fragment to paste. Reads only — nothing "
      + "is written.",
    type: PromotePreview,
  })
  async promotePreview(@Query("verdictId") verdictId?: string): Promise<PromotePreview> {
    const id = assertVerdictIdParam(verdictId, "promote-preview");
    const verdict = await this.readVerdict(id, "promote-preview");
    const reused = await this.reusable(verdict, "promote-preview");
    const preview: PromotePreview = {
      verdict: toVerdictSummary(verdict),
      embeddingReusable: reused !== undefined,
      packSnippet: "",
    };
    // Best-effort by design: no stored embedding, or a store that cannot search, just means
    // there is nothing to suggest — only `near` treats a missing search as an error.
    const store = this.admin.stores.anchorStore;
    const search = store.nearest;
    const suggestion =
      verdict.embedding === undefined || search === undefined
        ? undefined
        : (await search.call(store, verdict.embedding.vector, { limit: 1 }))[0];
    if (suggestion !== undefined) {
      preview.suggestion = {
        cluster: suggestion.cluster,
        family: this.admin.wiring.familyOf(suggestion.cluster),
        similarity: suggestion.similarity,
      };
    }
    preview.packSnippet = JSON.stringify({
      // No suggestion → an empty template; `out` is the conservative default (a wrong `in` row
      // launders a deflection into the in-family).
      cluster: suggestion?.cluster ?? "",
      family:
        suggestion === undefined
          ? ("out" as const)
          : this.admin.wiring.familyOf(suggestion.cluster),
      // The nearest row's utterance — the ledger carries no raw text, so the preview cannot
      // quote the verdict itself; replace this when you paste.
      utterances: suggestion === undefined ? [] : [suggestion.utterance],
    });
    return preview;
  }

  /** Sweep one pack's rows — the re-seed step a versioned pack install runs first. */
  @Delete("pack/:packId")
  @ApiParam({
    name: "packId",
    description: "The pack whose rows to sweep — every row stamped with it, whatever its version.",
    schema: { type: "string" },
  })
  @ApiQuery({
    name: "keepVersion",
    required: false,
    description: "Spare exactly one version's rows — the bump's keep-the-old-live-until-the-new-"
      + "lands step.",
    schema: { type: "string" },
  })
  // Inline schema, not a DTO: a shape with no fields beyond a constant boolean earns no type.
  @ApiOkResponse({
    description: "The sweep ran. An unknown pack deletes nothing and answers the same.",
    schema: {
      type: "object",
      required: ["swept"],
      properties: {
        swept: {
          type: "boolean",
          description: "Always true — the port deletes nothing and throws nothing.",
        },
      },
    },
  })
  async sweepPack(
    @Param("packId") packId: string,
    @Query("keepVersion") keepVersion?: string,
  ): Promise<{ swept: true }> {
    await this.admin.stores.anchorStore.removeByPack(
      packId,
      keepVersion === undefined ? {} : { keepVersion },
    );
    return { swept: true };
  }

  /** Remove one row. An unknown id deletes nothing and throws nothing (the port's own rule). */
  // Declared BEFORE `remove`: Nest matches routes in registration order, and `:id` would
  // swallow `pack/travel-pack`.
  @Delete(":id")
  @ApiParam({
    name: "id",
    description: "The row's id — pg's identity PK, or the memory store's `anchor-N`. An unknown "
      + "id deletes nothing and answers the same.",
    schema: { type: "string" },
  })
  @ApiOkResponse({
    description: "The remove ran.",
    schema: {
      type: "object",
      required: ["removed"],
      properties: {
        removed: {
          type: "boolean",
          description: "Always true — the port deletes nothing and throws nothing.",
        },
      },
    },
  })
  async remove(@Param("id") id: string): Promise<{ removed: true }> {
    await this.admin.stores.anchorStore.remove(id);
    return { removed: true };
  }

  /** The store's upsert, stamped with the wiring's live corpus version on every write route. */
  private upsert(
    body: Pick<CreateAnchorBody, "utterance" | "cluster" | "modality" | "packId" | "packVersion">,
    embedding: ReusableEmbedding,
  ) {
    return this.admin.stores.anchorStore.upsert({
      cluster: body.cluster,
      utterance: body.utterance,
      modality: body.modality ?? "text",
      vector: embedding.vector,
      corpusVersion: this.admin.wiring.corpusVersion,
      modelVersion: embedding.modelVersion,
      // provenance rides only on what the caller explicitly declared
      ...(body.packId === undefined ? {} : { packId: body.packId }),
      ...(body.packVersion === undefined ? {} : { packVersion: body.packVersion }),
    });
  }

  /** The write-path embed: fresh text through the wiring's encoder, every time, no shortcuts. */
  private async embedFresh(utterance: string, modality?: "text"): Promise<ReusableEmbedding> {
    const embedded = await this.admin.wiring.embedding.embed(utterance, {
      modality: modality ?? "text",
    });
    return { vector: embedded.vector, modelVersion: embedded.modelVersion };
  }

  /** The verdict record for a route that names one: `getVerdict` answers `undefined` for a
   * miss (an id is a lookup, not a filter), and an operator route turns that into a loud
   * error naming the id — "nothing" is not a verdict. */
  private async readVerdict(id: number, surface: string): Promise<VerdictRecord> {
    const verdict = await getVerdict(this.requirePg(surface), id, { schema: this.admin.schema });
    if (verdict === undefined) {
      throw new Error(
        `asguard: ${surface} found no verdict with id ${id} — the ledger has no such row `
          + `(ids are the verdict table's identity PK; check /verdicts for the live ones)`,
      );
    }
    return verdict;
  }

  /** The reuse gate: the stored vector may seed the anchor only when the row names its encoder
   * (`embedModel` non-null is THE provenance authority) and the corpus is empty or single-stamped
   * with exactly that encoder — one embedding space. Anything else, re-embed. */
  private async reusable(
    verdict: VerdictRecord,
    surface: string,
  ): Promise<ReusableEmbedding | undefined> {
    if (verdict.embedding === undefined) return undefined;
    const stamp = verdict.embedModel;
    if (stamp === null) return undefined;
    const corpus = await corpusModelVersions(this.requirePg(surface), { schema: this.admin.schema });
    const singleStamped =
      corpus.length === 0 || (corpus.length === 1 && corpus[0] === stamp);
    return singleStamped ? { vector: verdict.embedding.vector, modelVersion: stamp } : undefined;
  }

  /** The pg/no-pg ruling at the route boundary — loud, never an empty reply. */
  private requirePg(surface: string): PgDeps {
    if (this.admin.pgDeps === undefined) throw new AdminRequiresPgError(surface);
    return this.admin.pgDeps;
  }
}

// Module-level helpers, never class members: TypeScript emits a private method into the .d.ts
// as a name-only `private x;`, and a non-exported module-level function is elided from the
// emit — which is what keeps pg-typed helpers out of a .d.ts this package has to resolve.

/** The explicit pick: the readable fields, never the vector, never a spread. The parameter is
 * the DTO shape, which the store's row satisfies structurally — core's type is not imported. */
function toAnchorRow(row: AnchorRowDto): AnchorRowDto {
  const dto: AnchorRowDto = {
    id: row.id,
    cluster: row.cluster,
    utterance: row.utterance,
    corpusVersion: row.corpusVersion,
    modelVersion: row.modelVersion,
    modality: row.modality,
  };
  if (row.packId !== undefined) dto.packId = row.packId;
  if (row.packVersion !== undefined) dto.packVersion = row.packVersion;
  return dto;
}

/** The suspect's reply: the row's readable fields key by key, plus `similarity` — same
 * no-spread rule as every reply above. */
function toSuspect(row: AnchorRowDto & { similarity: number }): SuspectAnchorDto {
  const suspect: SuspectAnchorDto = {
    id: row.id,
    cluster: row.cluster,
    utterance: row.utterance,
    corpusVersion: row.corpusVersion,
    modelVersion: row.modelVersion,
    modality: row.modality,
    similarity: row.similarity,
  };
  if (row.packId !== undefined) suspect.packId = row.packId;
  if (row.packVersion !== undefined) suspect.packVersion = row.packVersion;
  return suspect;
}

/** The verdict subset the preview shows — `lang` stays an absent key when none was recorded. */
function toVerdictSummary(verdict: VerdictRecord): VerdictSummary {
  const summary: VerdictSummary = {
    id: verdict.id,
    action: verdict.action,
    leg: verdict.leg,
    flagged: verdict.flagged,
    ...(verdict.lang === null ? {} : { lang: verdict.lang }),
  };
  return summary;
}

/** Absent means today's corpus (`text`); unknown is a caller bug, refused rather than returned
 * as a silently empty list. */
function assertModality(raw: string | undefined): (typeof MODALITIES)[number] {
  if (raw === undefined) return "text";
  if (!(MODALITIES as readonly string[]).includes(raw)) {
    throw new Error(
      `asguard: ?modality= must be one of ${MODALITIES.join(", ")} — received "${raw}"`,
    );
  }
  return raw as (typeof MODALITIES)[number];
}

/** The query-string verdict id; a value that would die inside pg must not arrive mislabeled
 * as a pg failure. */
function assertVerdictIdParam(raw: string | undefined, surface: string): number {
  if (raw === undefined || raw === "") {
    throw new Error(`asguard: ${surface} needs a ?verdictId= — the verdict row to read`);
  }
  const id = Number(raw);
  if (!Number.isInteger(id)) {
    throw new Error(`asguard: ${surface}'s ?verdictId= must be an integer row id — received "${raw}"`);
  }
  return id;
}

/** Absent leaves the port's own default (5); a non-count is a caller bug, refused here. */
function assertLimit(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 0) {
    throw new Error(`asguard: ?limit= must be a non-negative integer — received "${raw}"`);
  }
  return limit;
}
