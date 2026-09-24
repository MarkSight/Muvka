import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { CREATION_GENERATION_PROFILE_REGISTRY } from "@/lib/server/creationGenerationRegistry";
import { getCreationThreadForUser } from "@/lib/server/dataObjects/creationThreadCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { resolveGenerationProfile } from "@markartland/providers";
import {
  CreationScopeSelectionSchema,
  type GenerationCapabilityConflict,
  type GenerationCapabilityProfile,
  GenerationRecipeSchema,
  projectGenerationCapabilityForUi,
  validateGenerationRecipeCapability,
} from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * Side-effect-free generation recipe validation (D-009/D-017/D-021, T027).
 *
 * This is a pure precheck for the composer: it NEVER writes the database,
 * uploads files or creates a generation request — every answer is derived from
 * the capability registry alone. `availability` is deliberately empty so
 * account/health state cannot influence the precheck, and no chosen profile is
 * returned: selection belongs to the resolver at submit time (T-E05-F03-028).
 * Invalid controls surface as field-level conflicts instead of silent fixes
 * (D-009: 未经确认不静默降级), so `automaticAdjustments` is always empty.
 */

// Same registry as submit and the catalog (lib/server/creationGenerationRegistry).
const GENERATION_PROFILE_REGISTRY: readonly GenerationCapabilityProfile[] =
  CREATION_GENERATION_PROFILE_REGISTRY;

const ValidateBodySchema = z
  .object({
    scope: CreationScopeSelectionSchema,
    // Only used to read the thread's scope for future extensions (e.g.
    // project-scoped model overrides). This phase only checks visibility —
    // scope/thread consistency is enforced by the submit API (T-E05-F03-028).
    threadId: z.string().min(1).max(128).optional(),
    recipe: z.unknown(),
  })
  .strict();

function profileRef(profile: GenerationCapabilityProfile): string {
  // Same shape as projectGenerationCapabilityForUi().profileRef.
  return `${profile.providerId}:${profile.modelName}:${profile.profileVersion}`;
}

function dedupeConflicts(
  conflicts: readonly GenerationCapabilityConflict[],
): GenerationCapabilityConflict[] {
  // Field-level aggregation: one entry per (code, path) — the per-profileRef
  // detail in `profileConflicts` preserves everything the flat list collapses.
  const seen = new Set<string>();
  const unique: GenerationCapabilityConflict[] = [];
  for (const conflict of conflicts) {
    const key = `${conflict.code}:${conflict.path.join("|")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(conflict);
  }
  return unique;
}

export async function POST(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsedBody = ValidateBodySchema.safeParse(await readJsonBodyOrNull(req));
  if (!parsedBody.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsedBody.error.flatten() },
      { status: 400 },
    );

  // Authorization first: foreign/missing projects and invisible threads all
  // read as 404, exactly like every other scoped route.
  const { scope, threadId } = parsedBody.data;
  if (scope.kind === "project") {
    const project = await requireProject(scope.projectId);
    if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const { db } = serverContext();
  if (threadId !== undefined) {
    const thread = getCreationThreadForUser(db, userId, threadId);
    if (!thread.ok) return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const parsedRecipe = GenerationRecipeSchema.safeParse(parsedBody.data.recipe);
  if (!parsedRecipe.success) {
    // D-009: a structurally incomplete DRAFT OBJECT (e.g. the untouched
    // empty-state draft) is a normal UI state, not a malformed request —
    // answer 200 with the capability matrix so the spec bar can bootstrap.
    // A non-object recipe is genuine garbage and stays a 400.
    if (typeof parsedBody.data.recipe !== "object" || parsedBody.data.recipe === null) {
      return NextResponse.json({ error: "invalid_recipe" }, { status: 400 });
    }
    return NextResponse.json({
      valid: false,
      conflicts: [
        {
          code: "recipe_incomplete",
          path: [],
          messageKey: "generation.capability.recipe_incomplete",
        },
      ],
      allCapabilities: GENERATION_PROFILE_REGISTRY.map((profile) =>
        projectGenerationCapabilityForUi(profile),
      ),
    });
  }

  // Precheck is 200 even when nothing is legal — a failed validation is a
  // valid answer about the recipe, not a malformed request (no 422 here).
  const perProfile = GENERATION_PROFILE_REGISTRY.map((profile) => ({
    profile,
    conflicts: validateGenerationRecipeCapability({
      recipe: parsedRecipe.data,
      profile,
    }),
  }));
  const legalProfiles = perProfile
    .filter((entry) => entry.conflicts.length === 0)
    .map((entry) => entry.profile);

  // Resolver pass over the same registry: keeps the normalized recipe shape
  // identical to what submit-time resolution will produce (pure capability
  // comparison — see the file comment for the empty availability contract).
  const resolution = resolveGenerationProfile({
    recipe: parsedRecipe.data,
    profiles: GENERATION_PROFILE_REGISTRY,
    availability: [],
  });

  // D-017 shared UI projection over EVERY offered profile: the spec bar must
  // render the real capability matrix even while the current draft is illegal
  // (D-009 "非法控件不隐藏问题") — otherwise an out-of-matrix default could
  // never bootstrap into a legal combination.
  const allCapabilities = GENERATION_PROFILE_REGISTRY.map((profile) =>
    projectGenerationCapabilityForUi(profile),
  );

  if (legalProfiles.length === 0) {
    // The flat list explains the profiles the draft is actually aimed at: the
    // pinned one, else those serving the draft's modality+mode. A sibling
    // workflow that simply has no such mode (local H3 I2V vs Ref2VA) must not
    // leak a "mode unsupported" complaint into the composer.
    const selection = parsedRecipe.data.selection;
    const pinned =
      selection.policy === "pinned" && "providerId" in selection
        ? perProfile.filter(
            (entry) =>
              entry.profile.providerId === selection.providerId &&
              entry.profile.modelName === selection.modelName,
          )
        : [];
    const aimed = perProfile.filter(
      (entry) =>
        !entry.conflicts.some(
          (conflict) =>
            conflict.code === "mode_unsupported" || conflict.code === "modality_unsupported",
        ),
    );
    const explained = pinned.length > 0 ? pinned : aimed.length > 0 ? aimed : perProfile;
    return NextResponse.json({
      valid: false,
      normalizedRecipe: resolution.normalizedRecipe,
      // Flat field-level aggregation (deduped across profiles) plus the
      // per-profileRef detail the UI needs to explain each rejected model.
      conflicts: dedupeConflicts(explained.flatMap((entry) => entry.conflicts)),
      profileConflicts: perProfile
        .filter((entry) => entry.conflicts.length > 0)
        .map((entry) => ({ profileRef: profileRef(entry.profile), conflicts: entry.conflicts })),
      allCapabilities,
    });
  }

  return NextResponse.json({
    valid: true,
    normalizedRecipe: resolution.normalizedRecipe,
    capabilities: legalProfiles.map((profile) => projectGenerationCapabilityForUi(profile)),
    allCapabilities,
    automaticAdjustments: [],
  });
}
