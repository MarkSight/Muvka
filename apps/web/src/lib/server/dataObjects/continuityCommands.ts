import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  episodeCharacterBindings,
  mediaAssetVersions,
  scriptEpisodes,
  storyboardAssets,
  storyboards,
} from "@markartland/db";
import {
  ContinuityEnforcement,
  ContinuityPolicy,
  newId,
  now,
  projectChange,
} from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { resolveAssetIdentity } from "../assetIdentityResolver";
import {
  type DomainFailure,
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";

const IdSchema = z.string().trim().min(1);

export const UpdateEpisodeContinuityInputSchema = z
  .object({
    scriptEpisodeId: IdSchema,
    policy: ContinuityPolicy.optional(),
    enforcement: ContinuityEnforcement.optional(),
  })
  .strict()
  .refine((input) => input.policy !== undefined || input.enforcement !== undefined, {
    message: "policy or enforcement is required",
  });

export const EpisodeCharacterBindingInputSchema = z
  .object({
    scriptEpisodeId: IdSchema,
    characterAssetId: IdSchema,
    boundAssetKind: z.enum(["asset", "derived_asset"]),
    boundAssetId: IdSchema,
  })
  .strict();

export type UpdateEpisodeContinuityInput = z.infer<typeof UpdateEpisodeContinuityInputSchema>;
export type EpisodeCharacterBindingInput = z.infer<typeof EpisodeCharacterBindingInputSchema>;

export const BootstrapEpisodeCharacterBindingInputSchema = z
  .object({
    scriptEpisodeId: IdSchema,
    characterAssetId: IdSchema.optional(),
    characterName: IdSchema.optional(),
  })
  .strict()
  .refine(
    (input) =>
      Number(input.characterAssetId !== undefined) + Number(input.characterName !== undefined) ===
      1,
    { message: "exactly one of characterAssetId or characterName is required" },
  );

export const ResolveEffectiveCharacterBindingInputSchema = z
  .object({
    scriptEpisodeId: IdSchema,
    characterAssetId: IdSchema,
    storyboardId: IdSchema.optional(),
  })
  .strict();

export type EffectiveCharacterBindingSource =
  | "storyboard_override"
  | "episode_binding"
  | "base_asset";

export interface EffectiveCharacterBinding {
  scriptEpisodeId: string;
  characterAssetId: string;
  effectiveAssetKind: "asset" | "derived_asset";
  effectiveAssetId: string;
  source: EffectiveCharacterBindingSource;
  imagePath: string;
  /** Present when the image is registered in immutable media versions. */
  contentHash: string | null;
  contentAvailability: "image_and_hash" | "image_only";
}

export type EffectiveCharacterBindingResult =
  | {
      ok: true;
      value: EffectiveCharacterBinding;
      reused?: boolean;
    }
  | {
      ok: false;
      code: "ambiguous_binding" | "reference_unavailable";
      message: string;
      retryable: false;
      details?: Record<string, unknown>;
    };

function bindingFailure(
  code: "ambiguous_binding" | "reference_unavailable",
  message: string,
  details?: Record<string, unknown>,
): EffectiveCharacterBindingResult {
  return {
    ok: false,
    code,
    message,
    retryable: false,
    ...(details === undefined ? {} : { details }),
  };
}

type EpisodeContinuityView = {
  scriptEpisodeId: string;
  policy: z.infer<typeof ContinuityPolicy>;
  enforcement: z.infer<typeof ContinuityEnforcement>;
  version: number;
  bindings: (typeof episodeCharacterBindings.$inferSelect)[];
};

function projectIdFrom(context: OperationContext): DomainFailure | string {
  const parsed = IdSchema.safeParse(context.projectId);
  return parsed.success ? parsed.data : domainFailure("invalid_input", "projectId is required");
}

function invalidInput(error: z.ZodError) {
  return domainFailure("invalid_input", "Invalid continuity input", {
    details: error.flatten(),
  });
}

function findEpisode(db: MarkArtLandDb, projectId: string, scriptEpisodeId: string) {
  return db
    .select()
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, scriptEpisodeId)))
    .get();
}

function findProjectCharacter(db: MarkArtLandDb, projectId: string, characterAssetId: string) {
  return db
    .select()
    .from(assets)
    .where(
      and(
        eq(assets.projectId, projectId),
        eq(assets.id, characterAssetId),
        eq(assets.type, "character"),
      ),
    )
    .get();
}

function imageHash(db: MarkArtLandDb, imagePath: string): string | null {
  const rows = db
    .select({ sha256: mediaAssetVersions.sha256 })
    .from(mediaAssetVersions)
    .where(eq(mediaAssetVersions.dataRef, imagePath))
    .all();
  const hashes = [...new Set(rows.map((row) => row.sha256))];
  return hashes.length === 1 ? (hashes[0] ?? null) : null;
}

function effectiveBindingSuccess(
  db: MarkArtLandDb,
  input: {
    scriptEpisodeId: string;
    characterAssetId: string;
    effectiveAssetKind: "asset" | "derived_asset";
    effectiveAssetId: string;
    source: EffectiveCharacterBindingSource;
    imagePath: string | null;
  },
): EffectiveCharacterBindingResult {
  const imagePath = input.imagePath?.trim();
  if (!imagePath) {
    return bindingFailure(
      "reference_unavailable",
      `effective character binding ${input.effectiveAssetId} has no image reference`,
      {
        characterAssetId: input.characterAssetId,
        effectiveAssetId: input.effectiveAssetId,
        source: input.source,
      },
    );
  }
  const contentHash = imageHash(db, imagePath);
  return {
    ok: true,
    value: {
      scriptEpisodeId: input.scriptEpisodeId,
      characterAssetId: input.characterAssetId,
      effectiveAssetKind: input.effectiveAssetKind,
      effectiveAssetId: input.effectiveAssetId,
      source: input.source,
      imagePath,
      contentHash,
      contentAvailability: contentHash === null ? "image_only" : "image_and_hash",
    },
  };
}

/** Read the normalized episode policy and its complete binding set. */
export function getEpisodeContinuity(
  db: MarkArtLandDb,
  context: OperationContext,
  scriptEpisodeId: string,
): DomainResult<EpisodeContinuityView> {
  const projectId = projectIdFrom(context);
  if (typeof projectId !== "string") return projectId;
  const parsedId = IdSchema.safeParse(scriptEpisodeId);
  if (!parsedId.success) return invalidInput(parsedId.error);
  const episode = findEpisode(db, projectId, parsedId.data);
  if (!episode) return domainFailure("not_found", "Script episode not found");
  const policy = ContinuityPolicy.safeParse(episode.continuityPolicy);
  const enforcement = ContinuityEnforcement.safeParse(episode.continuityEnforcement);
  if (!policy.success || !enforcement.success) {
    return domainFailure("operation_failed", "Episode continuity settings are invalid");
  }
  const bindings = db
    .select()
    .from(episodeCharacterBindings)
    .where(
      and(
        eq(episodeCharacterBindings.projectId, projectId),
        eq(episodeCharacterBindings.scriptEpisodeId, parsedId.data),
      ),
    )
    .all();
  return domainSuccess({
    scriptEpisodeId: episode.id,
    policy: policy.data,
    enforcement: enforcement.data,
    version: episode.version,
    bindings,
  });
}

/** Idempotently update episode-level policy with optimistic concurrency. */
export function updateEpisodeContinuity(
  db: MarkArtLandDb,
  context: OperationContext,
  input: UpdateEpisodeContinuityInput,
): DomainResult<EpisodeContinuityView> {
  const projectId = projectIdFrom(context);
  if (typeof projectId !== "string") return projectId;
  const parsed = UpdateEpisodeContinuityInputSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const current = findEpisode(db, projectId, parsed.data.scriptEpisodeId);
  if (!current) return domainFailure("not_found", "Script episode not found");
  if (context.expectedVersion === undefined || !Number.isInteger(context.expectedVersion)) {
    return domainFailure("invalid_input", "expectedVersion is required");
  }
  if (context.expectedVersion !== current.version) {
    return domainFailure("version_conflict", "Episode version conflict", {
      retryable: true,
      details: { currentVersion: current.version },
    });
  }
  const policy = parsed.data.policy ?? current.continuityPolicy;
  const enforcement = parsed.data.enforcement ?? current.continuityEnforcement;
  if (policy === current.continuityPolicy && enforcement === current.continuityEnforcement) {
    const unchanged = getEpisodeContinuity(db, context, current.id);
    return unchanged.ok
      ? domainSuccess(unchanged.value, [], { version: current.version, reused: true })
      : unchanged;
  }
  const updated = db
    .update(scriptEpisodes)
    .set({
      continuityPolicy: policy,
      continuityEnforcement: enforcement,
      version: current.version + 1,
      updatedAt: now(),
    })
    .where(
      and(
        eq(scriptEpisodes.projectId, projectId),
        eq(scriptEpisodes.id, current.id),
        eq(scriptEpisodes.version, current.version),
      ),
    )
    .run();
  if (updated.changes === 0) {
    return domainFailure("version_conflict", "Episode version conflict", {
      retryable: true,
      details: { currentVersion: findEpisode(db, projectId, current.id)?.version },
    });
  }
  const value = getEpisodeContinuity(db, context, current.id);
  return value.ok
    ? domainSuccess(
        value.value,
        [projectChange("script_episodes", { projectId, objectId: current.id })],
        { version: value.value.version },
      )
    : value;
}

/**
 * Bind one base character to itself or to a variation derived from that exact
 * base. Repeating an identical command is a no-op; changing the target updates
 * the existing episode/character row instead of creating a duplicate.
 */
export function upsertEpisodeCharacterBinding(
  db: MarkArtLandDb,
  context: OperationContext,
  input: EpisodeCharacterBindingInput,
): DomainResult<typeof episodeCharacterBindings.$inferSelect> {
  const projectId = projectIdFrom(context);
  if (typeof projectId !== "string") return projectId;
  const parsed = EpisodeCharacterBindingInputSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const value = parsed.data;
  if (!findEpisode(db, projectId, value.scriptEpisodeId)) {
    return domainFailure("invalid_relation", "Episode does not belong to project");
  }
  const character = db
    .select({ id: assets.id })
    .from(assets)
    .where(
      and(
        eq(assets.projectId, projectId),
        eq(assets.id, value.characterAssetId),
        eq(assets.type, "character"),
      ),
    )
    .get();
  if (!character) {
    return domainFailure("invalid_relation", "Base character does not belong to project");
  }
  if (value.boundAssetKind === "asset") {
    if (value.boundAssetId !== character.id) {
      return domainFailure("invalid_relation", "Bound base asset must match the character");
    }
  } else {
    const derived = db
      .select({ id: derivedAssets.id, baseAssetId: derivedAssets.baseAssetId })
      .from(derivedAssets)
      .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, value.boundAssetId)))
      .get();
    if (!derived || derived.baseAssetId !== character.id) {
      return domainFailure(
        "invalid_relation",
        "Bound derived asset must belong to the base character and project",
      );
    }
  }
  const current = db
    .select()
    .from(episodeCharacterBindings)
    .where(
      and(
        eq(episodeCharacterBindings.projectId, projectId),
        eq(episodeCharacterBindings.scriptEpisodeId, value.scriptEpisodeId),
        eq(episodeCharacterBindings.characterAssetId, value.characterAssetId),
      ),
    )
    .get();
  if (
    current &&
    current.boundAssetKind === value.boundAssetKind &&
    current.boundAssetId === value.boundAssetId
  ) {
    return domainSuccess(current, [], { reused: true });
  }
  db.insert(episodeCharacterBindings)
    .values({ id: newId("ecb"), projectId, ...value })
    .onConflictDoUpdate({
      target: [episodeCharacterBindings.scriptEpisodeId, episodeCharacterBindings.characterAssetId],
      set: { boundAssetKind: value.boundAssetKind, boundAssetId: value.boundAssetId },
    })
    .run();
  const row = db
    .select()
    .from(episodeCharacterBindings)
    .where(
      and(
        eq(episodeCharacterBindings.projectId, projectId),
        eq(episodeCharacterBindings.scriptEpisodeId, value.scriptEpisodeId),
        eq(episodeCharacterBindings.characterAssetId, value.characterAssetId),
      ),
    )
    .get();
  if (!row) return domainFailure("operation_failed", "Continuity binding disappeared after write");
  return domainSuccess(row, [
    projectChange("script_episodes", {
      projectId,
      scriptEpisodeId: value.scriptEpisodeId,
      objectId: value.characterAssetId,
    }),
  ]);
}

/**
 * Resolve one character's effective visual binding without mutating it.
 * Normalized storyboard joins are the only shot-level override source; the
 * function never parses prompt text or picks a visually similar variation.
 */
export function resolveEffectiveCharacterBinding(
  db: MarkArtLandDb,
  context: OperationContext,
  input: z.input<typeof ResolveEffectiveCharacterBindingInputSchema>,
): EffectiveCharacterBindingResult {
  const projectId = projectIdFrom(context);
  if (typeof projectId !== "string") {
    return bindingFailure("reference_unavailable", "projectId is required");
  }
  const parsed = ResolveEffectiveCharacterBindingInputSchema.safeParse(input);
  if (!parsed.success) {
    return bindingFailure("reference_unavailable", "Invalid effective binding input", {
      issues: parsed.error.issues.map((issue) => issue.message),
    });
  }
  const value = parsed.data;
  if (!findEpisode(db, projectId, value.scriptEpisodeId)) {
    return bindingFailure("reference_unavailable", "Episode does not belong to project");
  }
  const character = findProjectCharacter(db, projectId, value.characterAssetId);
  if (!character) {
    return bindingFailure("reference_unavailable", "Base character does not belong to project");
  }

  if (value.storyboardId) {
    const storyboard = db
      .select({ id: storyboards.id, scriptEpisodeId: storyboards.scriptEpisodeId })
      .from(storyboards)
      .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, value.storyboardId)))
      .get();
    if (!storyboard || storyboard.scriptEpisodeId !== value.scriptEpisodeId) {
      return bindingFailure(
        "reference_unavailable",
        "Storyboard does not belong to the requested episode and project",
      );
    }
    const overrideRefs = db
      .select({ assetId: storyboardAssets.assetId })
      .from(storyboardAssets)
      .where(
        and(
          eq(storyboardAssets.projectId, projectId),
          eq(storyboardAssets.storyboardId, value.storyboardId),
          eq(storyboardAssets.assetKind, "derived_asset"),
        ),
      )
      .all();
    const overrides = overrideRefs.flatMap((reference) => {
      const derived = db
        .select()
        .from(derivedAssets)
        .where(
          and(
            eq(derivedAssets.projectId, projectId),
            eq(derivedAssets.id, reference.assetId),
            eq(derivedAssets.baseAssetId, character.id),
          ),
        )
        .get();
      return derived ? [derived] : [];
    });
    if (overrides.length > 1) {
      return bindingFailure(
        "ambiguous_binding",
        "Storyboard declares multiple derived overrides for one base character",
        { candidateAssetIds: overrides.map((override) => override.id).sort() },
      );
    }
    const override = overrides[0];
    if (override) {
      return effectiveBindingSuccess(db, {
        scriptEpisodeId: value.scriptEpisodeId,
        characterAssetId: character.id,
        effectiveAssetKind: "derived_asset",
        effectiveAssetId: override.id,
        source: "storyboard_override",
        imagePath: override.generatedImagePath ?? override.referenceImagePath,
      });
    }
  }

  const bindings = db
    .select()
    .from(episodeCharacterBindings)
    .where(
      and(
        eq(episodeCharacterBindings.projectId, projectId),
        eq(episodeCharacterBindings.scriptEpisodeId, value.scriptEpisodeId),
        eq(episodeCharacterBindings.characterAssetId, character.id),
      ),
    )
    .all();
  if (bindings.length > 1) {
    return bindingFailure(
      "ambiguous_binding",
      "Episode has multiple bindings for one base character",
      { bindingIds: bindings.map((binding) => binding.id).sort() },
    );
  }
  const binding = bindings[0];
  if (binding?.boundAssetKind === "derived_asset") {
    const derived = db
      .select()
      .from(derivedAssets)
      .where(
        and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, binding.boundAssetId)),
      )
      .get();
    if (!derived || derived.baseAssetId !== character.id) {
      return bindingFailure(
        "reference_unavailable",
        "Episode derived binding does not belong to the base character and project",
        { boundAssetId: binding.boundAssetId },
      );
    }
    return effectiveBindingSuccess(db, {
      scriptEpisodeId: value.scriptEpisodeId,
      characterAssetId: character.id,
      effectiveAssetKind: "derived_asset",
      effectiveAssetId: derived.id,
      source: "episode_binding",
      imagePath: derived.generatedImagePath ?? derived.referenceImagePath,
    });
  }
  if (binding && (binding.boundAssetKind !== "asset" || binding.boundAssetId !== character.id)) {
    return bindingFailure(
      "reference_unavailable",
      "Episode base binding does not point to the requested character",
      { boundAssetId: binding.boundAssetId },
    );
  }
  return effectiveBindingSuccess(db, {
    scriptEpisodeId: value.scriptEpisodeId,
    characterAssetId: character.id,
    effectiveAssetKind: "asset",
    effectiveAssetId: character.id,
    source: binding ? "episode_binding" : "base_asset",
    imagePath: character.generatedImagePath ?? character.referenceImagePath ?? character.filePath,
  });
}

/**
 * Add a conservative base→self episode binding. Name/alias lookup must resolve
 * to exactly one project character; an existing user binding is preserved.
 */
export function bootstrapEpisodeCharacterBinding(
  db: MarkArtLandDb,
  context: OperationContext,
  input: z.input<typeof BootstrapEpisodeCharacterBindingInputSchema>,
): EffectiveCharacterBindingResult {
  const projectId = projectIdFrom(context);
  if (typeof projectId !== "string") {
    return bindingFailure("reference_unavailable", "projectId is required");
  }
  const parsed = BootstrapEpisodeCharacterBindingInputSchema.safeParse(input);
  if (!parsed.success) {
    return bindingFailure("reference_unavailable", "Invalid binding bootstrap input", {
      issues: parsed.error.issues.map((issue) => issue.message),
    });
  }
  const value = parsed.data;
  if (!findEpisode(db, projectId, value.scriptEpisodeId)) {
    return bindingFailure("reference_unavailable", "Episode does not belong to project");
  }

  let characterAssetId = value.characterAssetId;
  if (value.characterName) {
    const candidates = db
      .select()
      .from(assets)
      .where(and(eq(assets.projectId, projectId), eq(assets.type, "character")))
      .all();
    const resolution = resolveAssetIdentity({
      type: "character",
      name: value.characterName,
      candidates,
    });
    if (resolution.decision === "ambiguous") {
      return bindingFailure(
        "ambiguous_binding",
        `Character name ${value.characterName} resolves to multiple base assets`,
        { candidateAssetIds: resolution.candidates.map((candidate) => candidate.assetId) },
      );
    }
    if (resolution.decision === "create") {
      return bindingFailure(
        "reference_unavailable",
        `Character name ${value.characterName} has no project asset`,
      );
    }
    characterAssetId = resolution.assetId;
  }
  if (!characterAssetId || !findProjectCharacter(db, projectId, characterAssetId)) {
    return bindingFailure("reference_unavailable", "Base character does not belong to project");
  }

  const existing = db
    .select()
    .from(episodeCharacterBindings)
    .where(
      and(
        eq(episodeCharacterBindings.projectId, projectId),
        eq(episodeCharacterBindings.scriptEpisodeId, value.scriptEpisodeId),
        eq(episodeCharacterBindings.characterAssetId, characterAssetId),
      ),
    )
    .get();
  if (!existing) {
    db.insert(episodeCharacterBindings)
      .values({
        id: newId("ecb"),
        projectId,
        scriptEpisodeId: value.scriptEpisodeId,
        characterAssetId,
        boundAssetKind: "asset",
        boundAssetId: characterAssetId,
      })
      .onConflictDoNothing()
      .run();
  }
  const resolved = resolveEffectiveCharacterBinding(db, context, {
    scriptEpisodeId: value.scriptEpisodeId,
    characterAssetId,
  });
  return resolved.ok ? { ...resolved, reused: existing !== undefined } : resolved;
}

/** Removing an already absent binding is a successful idempotent no-op. */
export function deleteEpisodeCharacterBinding(
  db: MarkArtLandDb,
  context: OperationContext,
  input: Pick<EpisodeCharacterBindingInput, "scriptEpisodeId" | "characterAssetId">,
): DomainResult<{ count: number }> {
  const projectId = projectIdFrom(context);
  if (typeof projectId !== "string") return projectId;
  const parsed = EpisodeCharacterBindingInputSchema.pick({
    scriptEpisodeId: true,
    characterAssetId: true,
  })
    .strict()
    .safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  if (!findEpisode(db, projectId, parsed.data.scriptEpisodeId)) {
    return domainFailure("invalid_relation", "Episode does not belong to project");
  }
  const result = db
    .delete(episodeCharacterBindings)
    .where(
      and(
        eq(episodeCharacterBindings.projectId, projectId),
        eq(episodeCharacterBindings.scriptEpisodeId, parsed.data.scriptEpisodeId),
        eq(episodeCharacterBindings.characterAssetId, parsed.data.characterAssetId),
      ),
    )
    .run();
  return domainSuccess(
    { count: result.changes },
    result.changes === 0
      ? []
      : [
          projectChange("script_episodes", {
            projectId,
            scriptEpisodeId: parsed.data.scriptEpisodeId,
            objectId: parsed.data.characterAssetId,
          }),
        ],
    { reused: result.changes === 0 },
  );
}
