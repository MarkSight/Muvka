import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  episodeProductionWorkspaces,
  projects,
  scriptEpisodeAssets,
  scriptEpisodes,
  scriptWorkspaces,
  storyboards,
  videoTracks,
} from "@markartland/db";
import {
  ClipBriefSchema,
  type ContinuityAuditItem,
  type ContinuityAuditStatus,
  type ContinuityEnforcement,
  ContinuityEnforcement as ContinuityEnforcementSchema,
  type ContinuityPolicy,
  ContinuityPolicy as ContinuityPolicySchema,
  newId,
  now,
  projectChange,
} from "@markartland/shared";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { auditEpisodeContinuity } from "../continuityAudit";
import {
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";

/** Scenario id every comic-drama project uses (`projects.projectType`). */
export const COMIC_DRAMA_SCENARIO_ID = "comic_drama";

/**
 * Pre-D-016 creation default. Both historical creation paths wrote exactly this
 * pair (the schema default and the production-plan projection), so it can never
 * be told apart from "the caller did not decide"; D-016 upgrades it for new
 * comic-drama episodes and leaves every other scenario byte-for-byte identical.
 */
export const LEGACY_EPISODE_CONTINUITY = {
  policy: "manual",
  enforcement: "off",
} satisfies EpisodeContinuitySetting;

/** D-016 default for newly created comic-drama episodes. */
export const COMIC_DRAMA_EPISODE_CONTINUITY = {
  policy: "manual",
  enforcement: "warn",
} satisfies EpisodeContinuitySetting;

export interface EpisodeContinuitySetting {
  policy: ContinuityPolicy;
  enforcement: ContinuityEnforcement;
}

export interface EpisodeContinuityDefaults extends EpisodeContinuitySetting {
  /** Raw `projects.projectType`, or null when the project row is missing. */
  scenario: string | null;
  /** True when the project runs the comic-drama scenario. */
  comicDrama: boolean;
}

/** Enforcement ordering; an upgrade may only strengthen, never weaken. */
const ENFORCEMENT_STRENGTH: Record<ContinuityEnforcement, number> = {
  off: 0,
  warn: 1,
  block_deterministic: 2,
};

/**
 * The scenario spelling is verified against the registry, not guessed: the
 * builtin `comic_drama` id is what `projects.projectType` stores. Separator and
 * case variants are folded so a hand-written `comic-drama` cannot silently
 * escape the D-016 default.
 */
export function isComicDramaScenario(projectType: string | null | undefined): boolean {
  if (typeof projectType !== "string") return false;
  return (
    projectType
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, "_") === COMIC_DRAMA_SCENARIO_ID
  );
}

/**
 * Resolve the continuity defaults for a newly created episode from the owning
 * project's scenario. A missing or unknown project/scenario keeps the legacy
 * default so no legacy project is silently upgraded by reading it.
 */
export function resolveEpisodeContinuityDefaults(
  db: Pick<MarkArtLandDb, "select">,
  projectId: string,
): EpisodeContinuityDefaults {
  const id = projectId?.trim();
  const project = id
    ? db
        .select({ projectType: projects.projectType })
        .from(projects)
        .where(eq(projects.id, id))
        .get()
    : undefined;
  const scenario = project?.projectType ?? null;
  const comicDrama = isComicDramaScenario(scenario);
  return comicDrama
    ? { scenario, comicDrama, ...COMIC_DRAMA_EPISODE_CONTINUITY }
    : { scenario, comicDrama, ...LEGACY_EPISODE_CONTINUITY };
}

export interface RequestedEpisodeContinuity {
  continuityPolicy?: string | null;
  continuityEnforcement?: string | null;
}

/**
 * Apply the scenario defaults to a creation request. A field keeps the caller's
 * value only when it is a valid, non-legacy choice (`block_deterministic`,
 * `inherit_previous_output`, …); unset fields and the legacy pair take the
 * scenario default, which is what makes comic-drama episodes default to warn.
 * Creation never rewrites an existing row: this only feeds insert values.
 */
export function applyEpisodeContinuityDefaults(
  requested: RequestedEpisodeContinuity,
  defaults: Pick<EpisodeContinuityDefaults, "policy" | "enforcement">,
): EpisodeContinuitySetting {
  const requestedPolicy = ContinuityPolicySchema.safeParse(requested.continuityPolicy);
  const requestedEnforcement = ContinuityEnforcementSchema.safeParse(
    requested.continuityEnforcement,
  );
  return {
    policy:
      requestedPolicy.success && requestedPolicy.data !== LEGACY_EPISODE_CONTINUITY.policy
        ? requestedPolicy.data
        : defaults.policy,
    enforcement:
      requestedEnforcement.success &&
      requestedEnforcement.data !== LEGACY_EPISODE_CONTINUITY.enforcement
        ? requestedEnforcement.data
        : defaults.enforcement,
  };
}

/** Projection-only episode writer. The caller owns the surrounding transaction
 * and revision policy; this command only inserts the episode aggregate row.
 * Continuity settings follow the owning project's scenario (D-016). */
export function createProjectedScriptEpisode(
  db: Pick<MarkArtLandDb, "select" | "insert">,
  input: typeof scriptEpisodes.$inferInsert,
) {
  const continuity = applyEpisodeContinuityDefaults(
    input,
    resolveEpisodeContinuityDefaults(db, input.projectId),
  );
  db.insert(scriptEpisodes)
    .values({
      ...input,
      continuityPolicy: continuity.policy,
      continuityEnforcement: continuity.enforcement,
    })
    .run();
  return db
    .select()
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, input.projectId), eq(scriptEpisodes.id, input.id)))
    .get();
}

/** Keep the deterministic plan→projection index in the existing workspace
 * owner. This is metadata only; generated media and candidates remain intact
 * when a plan patch removes a segment. */
export function saveProductionProjectionIndex(
  db: Pick<MarkArtLandDb, "select" | "insert" | "update">,
  input: {
    projectId: string;
    scriptEpisodeId: string;
    planId: string;
    indexValue: Record<string, unknown>;
    updatedAt: number;
  },
) {
  const current = db
    .select()
    .from(episodeProductionWorkspaces)
    .where(
      and(
        eq(episodeProductionWorkspaces.projectId, input.projectId),
        eq(episodeProductionWorkspaces.kind, "video_tracks"),
      ),
    )
    .get();
  const structured = current?.structured ?? {};
  const oldPlans = structured.productionPlans;
  const productionPlans =
    oldPlans && typeof oldPlans === "object" && !Array.isArray(oldPlans)
      ? { ...(oldPlans as Record<string, unknown>), [input.planId]: input.indexValue }
      : { [input.planId]: input.indexValue };
  if (current) {
    const previousValue =
      oldPlans && typeof oldPlans === "object" && !Array.isArray(oldPlans)
        ? (oldPlans as Record<string, unknown>)[input.planId]
        : undefined;
    if (JSON.stringify(previousValue) === JSON.stringify(input.indexValue)) {
      return { id: current.id, changed: false };
    }
    db.update(episodeProductionWorkspaces)
      .set({
        structured: { ...structured, productionPlans },
        version: current.version + 1,
        updatedAt: input.updatedAt,
      })
      .where(
        and(
          eq(episodeProductionWorkspaces.id, current.id),
          eq(episodeProductionWorkspaces.version, current.version),
        ),
      )
      .run();
    return { id: current.id, changed: true };
  }
  const id = newId("epw");
  db.insert(episodeProductionWorkspaces)
    .values({
      id,
      projectId: input.projectId,
      scriptEpisodeId: input.scriptEpisodeId,
      kind: "video_tracks",
      content: "",
      structured: { productionPlans },
      version: 1,
      updatedAt: input.updatedAt,
    })
    .run();
  return { id, changed: true };
}

export function updateScriptEpisodeState(
  db: MarkArtLandDb,
  context: OperationContext,
  id: string,
  patch: { extractState: string; errorReason?: string | null },
) {
  const projectId = context.projectId?.trim();
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = db
    .select()
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, id)))
    .get();
  if (!current) return domainFailure("not_found", "Script episode not found");
  db.update(scriptEpisodes).set(patch).where(eq(scriptEpisodes.id, id)).run();
  const value = db.select().from(scriptEpisodes).where(eq(scriptEpisodes.id, id)).get();
  if (!value) return domainFailure("operation_failed", "Script episode disappeared after update");
  return domainSuccess(value, [projectChange("script_episodes", { projectId, objectId: id })]);
}

export function deleteScriptEpisodes(
  db: MarkArtLandDb,
  context: OperationContext,
  ids: string[],
): DomainResult<{ count: number; deletedIds: string[] }> {
  const projectId = context.projectId?.trim();
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const uniqueIds = [...new Set(ids.filter(Boolean))];
  if (uniqueIds.length === 0) return domainSuccess({ count: 0, deletedIds: [] });
  const deletedIds = db
    .select({ id: scriptEpisodes.id })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), inArray(scriptEpisodes.id, uniqueIds)))
    .all()
    .map((row) => row.id);
  if (deletedIds.length === 0) return domainSuccess({ count: 0, deletedIds: [] });

  db.transaction((tx) => {
    tx.delete(episodeProductionWorkspaces)
      .where(
        and(
          eq(episodeProductionWorkspaces.projectId, projectId),
          inArray(episodeProductionWorkspaces.scriptEpisodeId, deletedIds),
        ),
      )
      .run();
    tx.delete(scriptEpisodeAssets)
      .where(
        and(
          eq(scriptEpisodeAssets.projectId, projectId),
          inArray(scriptEpisodeAssets.scriptEpisodeId, deletedIds),
        ),
      )
      .run();
    tx.update(storyboards)
      .set({ scriptEpisodeId: null })
      .where(
        and(eq(storyboards.projectId, projectId), inArray(storyboards.scriptEpisodeId, deletedIds)),
      )
      .run();
    tx.update(videoTracks)
      .set({ scriptEpisodeId: null })
      .where(
        and(eq(videoTracks.projectId, projectId), inArray(videoTracks.scriptEpisodeId, deletedIds)),
      )
      .run();
    tx.delete(scriptEpisodes)
      .where(and(eq(scriptEpisodes.projectId, projectId), inArray(scriptEpisodes.id, deletedIds)))
      .run();
  });

  return domainSuccess({ count: deletedIds.length, deletedIds }, [
    projectChange("script_episodes", { projectId }),
  ]);
}

export type ClipPlanCommitResult =
  | { ok: false; error: "not_found"; message: string }
  | { ok: false; error: "missing_assets"; ids: string[] }
  | { ok: true; reused: boolean; episodeId: string; episode: number };

/** Atomically snapshots one recipe into a script episode and marks the row committed. */
export function commitClipPlanRow(
  db: MarkArtLandDb,
  projectId: string,
  rowId: string,
  batchId?: string,
): ClipPlanCommitResult {
  const workspace = db
    .select()
    .from(scriptWorkspaces)
    .where(and(eq(scriptWorkspaces.projectId, projectId), eq(scriptWorkspaces.kind, "clip_plan")))
    .get();
  if (!workspace) return { ok: false, error: "not_found", message: "Clip plan not found" };

  const rows = Array.isArray(workspace.structured?.rows) ? workspace.structured.rows : [];
  const rowIndex = rows.findIndex(
    (candidate) =>
      candidate && typeof candidate === "object" && (candidate as { id?: unknown }).id === rowId,
  );
  if (rowIndex < 0) return { ok: false, error: "not_found", message: "Clip recipe not found" };
  const parsed = ClipBriefSchema.safeParse(rows[rowIndex]);
  if (!parsed.success) return { ok: false, error: "not_found", message: "Clip recipe is invalid" };
  const row = parsed.data;

  if (row.scriptEpisodeId) {
    const committedEpisode = db
      .select({ id: scriptEpisodes.id, episode: scriptEpisodes.episode })
      .from(scriptEpisodes)
      .where(
        and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, row.scriptEpisodeId)),
      )
      .get();
    if (committedEpisode) {
      return {
        ok: true,
        reused: true,
        episodeId: committedEpisode.id,
        episode: committedEpisode.episode,
      };
    }
  }

  const referencedIds = [...new Set([...row.castAssetIds, ...row.sceneAssetIds])];
  const baseIds =
    referencedIds.length > 0
      ? db
          .select({ id: assets.id })
          .from(assets)
          .where(and(eq(assets.projectId, projectId), inArray(assets.id, referencedIds)))
          .all()
          .map((asset) => asset.id)
      : [];
  const derivedIds =
    referencedIds.length > 0
      ? db
          .select({ id: derivedAssets.id })
          .from(derivedAssets)
          .where(
            and(eq(derivedAssets.projectId, projectId), inArray(derivedAssets.id, referencedIds)),
          )
          .all()
          .map((asset) => asset.id)
      : [];
  const foundIds = new Set([...baseIds, ...derivedIds]);
  const missingIds = referencedIds.filter((id) => !foundIds.has(id));
  if (missingIds.length > 0) return { ok: false, error: "missing_assets", ids: missingIds };

  const episodes = db
    .select({ episode: scriptEpisodes.episode })
    .from(scriptEpisodes)
    .where(eq(scriptEpisodes.projectId, projectId))
    .all();
  const episodeNumber =
    episodes.length === 0 ? 1 : Math.max(...episodes.map((episode) => episode.episode)) + 1;
  const episodeId = newId("sep");
  const committedRow = {
    ...row,
    status: "committed" as const,
    scriptEpisodeId: episodeId,
    ...(batchId?.trim() ? { batchId: batchId.trim() } : {}),
  };
  const nextRows = rows.map((candidate, index) => (index === rowIndex ? committedRow : candidate));
  const timestamp = now();
  const continuity = applyEpisodeContinuityDefaults(
    {},
    resolveEpisodeContinuityDefaults(db, projectId),
  );

  db.transaction((tx) => {
    tx.insert(scriptEpisodes)
      .values({
        id: episodeId,
        projectId,
        episode: episodeNumber,
        name: row.title,
        content: "",
        structured: { clipBrief: committedRow },
        extractState: "idle",
        errorReason: null,
        continuityPolicy: continuity.policy,
        continuityEnforcement: continuity.enforcement,
        version: 0,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    for (const assetId of baseIds) {
      tx.insert(scriptEpisodeAssets)
        .values({
          id: newId("sea"),
          projectId,
          scriptEpisodeId: episodeId,
          assetId,
          assetKind: "asset",
          createdAt: timestamp,
        })
        .onConflictDoNothing()
        .run();
    }
    for (const assetId of derivedIds) {
      tx.insert(scriptEpisodeAssets)
        .values({
          id: newId("sea"),
          projectId,
          scriptEpisodeId: episodeId,
          assetId,
          assetKind: "derived_asset",
          createdAt: timestamp,
        })
        .onConflictDoNothing()
        .run();
    }
    tx.update(scriptWorkspaces)
      .set({
        structured: { ...workspace.structured, rows: nextRows },
        version: workspace.version + 1,
        updatedAt: timestamp,
      })
      .where(
        and(eq(scriptWorkspaces.id, workspace.id), eq(scriptWorkspaces.version, workspace.version)),
      )
      .run();
  });

  return { ok: true, reused: false, episodeId, episode: episodeNumber };
}

/** Non-pass findings kept in one upgrade preview; the count is always complete. */
export const UPGRADE_PREVIEW_ITEM_LIMIT = 25;

export const UpgradeEpisodeContinuityPolicyInputSchema = z
  .object({
    scriptEpisodeId: z.string().trim().min(1),
    /**
     * Strict boolean. Only an explicit `true` writes; there is no default and no
     * string coercion, so no batch or orchestrator path can confirm implicitly.
     */
    confirmed: z.boolean().optional(),
  })
  .strict();

export type UpgradeEpisodeContinuityPolicyInput = z.input<
  typeof UpgradeEpisodeContinuityPolicyInputSchema
>;

/** Bounded view of what the upgraded enforcement would start enforcing. */
export interface EpisodeContinuityUpgradeAudit {
  status: ContinuityAuditStatus;
  counts: {
    blocked: number;
    warning: number;
    unverifiable: number;
    unavailable: number;
  };
  /** Non-pass findings in stable audit order, capped at UPGRADE_PREVIEW_ITEM_LIMIT. */
  items: ContinuityAuditItem[];
  /** Findings omitted by the cap. */
  omitted: number;
}

export interface EpisodeContinuityUpgradePreview {
  scriptEpisodeId: string;
  projectId: string;
  /** `projects.projectType`, or null when the project row is missing. */
  scenario: string | null;
  comicDrama: boolean;
  current: EpisodeContinuitySetting & { version: number };
  /** Scenario defaults, never weaker than `current` enforcement. */
  target: EpisodeContinuitySetting;
  /** `target` differs from `current`: confirming would write. */
  changed: boolean;
  /** This call wrote the episode. */
  applied: boolean;
  /** An explicit `confirmed: true` is still required before anything is written. */
  requiresConfirmation: boolean;
  /** Episode version after the call; unchanged unless `applied`. */
  version: number;
  audit: EpisodeContinuityUpgradeAudit;
}

/**
 * Explicit, project-scoped upgrade of one episode's continuity enforcement to
 * the scenario default (D-016). The command is read-only until the caller
 * passes `confirmed: true`, always returns the audit preview of what the new
 * enforcement would cover, and is guarded by `expectedVersion` so a stale
 * preview or a concurrent confirm fails with `version_conflict` instead of
 * silently overwriting a newer decision. It never rewrites a policy and never
 * weakens an enforcement, so re-running it on an upgraded episode is a no-op
 * that does not mint a new version.
 */
export function upgradeEpisodeContinuityPolicy(
  db: MarkArtLandDb,
  context: OperationContext,
  input: UpgradeEpisodeContinuityPolicyInput,
): DomainResult<EpisodeContinuityUpgradePreview> {
  const projectId = context.projectId?.trim();
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const parsed = UpgradeEpisodeContinuityPolicyInputSchema.safeParse(input);
  if (!parsed.success) {
    return domainFailure("invalid_input", "Invalid continuity upgrade input", {
      details: parsed.error.flatten(),
    });
  }
  // Project-scoped lookup: an id owned by another project is simply not found.
  const current = db
    .select()
    .from(scriptEpisodes)
    .where(
      and(
        eq(scriptEpisodes.projectId, projectId),
        eq(scriptEpisodes.id, parsed.data.scriptEpisodeId),
      ),
    )
    .get();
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
  const currentPolicy = ContinuityPolicySchema.safeParse(current.continuityPolicy);
  const currentEnforcement = ContinuityEnforcementSchema.safeParse(current.continuityEnforcement);
  if (!currentPolicy.success || !currentEnforcement.success) {
    return domainFailure("operation_failed", "Episode continuity settings are invalid");
  }

  const defaults = resolveEpisodeContinuityDefaults(db, projectId);
  const target: EpisodeContinuitySetting = {
    policy: currentPolicy.data,
    enforcement:
      ENFORCEMENT_STRENGTH[defaults.enforcement] > ENFORCEMENT_STRENGTH[currentEnforcement.data]
        ? defaults.enforcement
        : currentEnforcement.data,
  };
  const changed = target.enforcement !== currentEnforcement.data;

  if (parsed.data.confirmed !== true || !changed) {
    return domainSuccess(buildUpgradePreview(db, projectId, current, target, changed), [], {
      version: current.version,
      reused: true,
    });
  }

  const updated = db
    .update(scriptEpisodes)
    .set({
      continuityPolicy: target.policy,
      continuityEnforcement: target.enforcement,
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
    const latest = db
      .select({ version: scriptEpisodes.version })
      .from(scriptEpisodes)
      .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, current.id)))
      .get();
    return domainFailure("version_conflict", "Episode version conflict", {
      retryable: true,
      details: { currentVersion: latest?.version },
    });
  }
  const value = db
    .select()
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, current.id)))
    .get();
  if (!value) return domainFailure("operation_failed", "Script episode disappeared after update");
  return domainSuccess(
    {
      ...buildUpgradePreview(db, projectId, current, target, true),
      applied: true,
      requiresConfirmation: false,
      version: value.version,
    },
    [projectChange("script_episodes", { projectId, objectId: current.id })],
    { version: value.version, reused: false },
  );
}

/** `episode` is the pre-call snapshot the preview was computed against. */
function buildUpgradePreview(
  db: MarkArtLandDb,
  projectId: string,
  episode: typeof scriptEpisodes.$inferSelect,
  target: EpisodeContinuitySetting,
  changed: boolean,
): EpisodeContinuityUpgradePreview {
  const audit = auditEpisodeContinuity(db, { projectId, episodeId: episode.id });
  const counts = { blocked: 0, warning: 0, unverifiable: 0, unavailable: 0 };
  for (const item of audit.items) {
    if (item.status === "blocked") counts.blocked += 1;
    else if (item.status === "warning") counts.warning += 1;
    else if (item.status === "unverifiable") counts.unverifiable += 1;
    else if (item.status === "unavailable") counts.unavailable += 1;
  }
  const defaults = resolveEpisodeContinuityDefaults(db, projectId);
  return {
    scriptEpisodeId: episode.id,
    projectId,
    scenario: defaults.scenario,
    comicDrama: defaults.comicDrama,
    current: {
      policy: episode.continuityPolicy,
      enforcement: episode.continuityEnforcement,
      version: episode.version,
    },
    target,
    changed,
    applied: false,
    requiresConfirmation: changed,
    version: episode.version,
    audit: {
      status: audit.status,
      counts,
      items: audit.items.slice(0, UPGRADE_PREVIEW_ITEM_LIMIT),
      omitted: Math.max(0, audit.items.length - UPGRADE_PREVIEW_ITEM_LIMIT),
    },
  };
}
