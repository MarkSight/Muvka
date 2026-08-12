import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  episodeCharacterBindings,
  scriptEpisodes,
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

type EpisodeContinuityView = {
  scriptEpisodeId: string;
  policy: z.infer<typeof ContinuityPolicy>;
  enforcement: z.infer<typeof ContinuityEnforcement>;
  version: number;
  bindings: (typeof episodeCharacterBindings.$inferSelect)[];
};

function projectIdFrom(context: OperationContext): DomainFailure | string {
  const parsed = IdSchema.safeParse(context.projectId);
  return parsed.success
    ? parsed.data
    : domainFailure("invalid_input", "projectId is required");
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
    .where(
      and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, scriptEpisodeId)),
    )
    .get();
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
      .where(
        and(
          eq(derivedAssets.projectId, projectId),
          eq(derivedAssets.id, value.boundAssetId),
        ),
      )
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
      target: [
        episodeCharacterBindings.scriptEpisodeId,
        episodeCharacterBindings.characterAssetId,
      ],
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
