import { createHash } from "node:crypto";
import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  episodeProductionWorkspaces,
  scriptEpisodes,
  storyboards,
  videoTracks,
} from "@markartland/db";
import {
  type CreativePlan,
  type PlanPatch,
  validateCreativePlan,
  validatePlanPatch,
} from "@markartland/shared";
import { newId, now } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import {
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./dataObjects/contracts";
import { applyPlanPatchOps } from "./dataObjects/creativePlanCommands";
import {
  createProjectedScriptEpisode,
  saveProductionProjectionIndex,
} from "./dataObjects/scriptEpisodeCommands";
import {
  detachProjectedStoryboards,
  replaceProjectedStoryboardAssets,
  upsertProjectedStoryboard,
} from "./dataObjects/storyboardCommands";
import {
  detachProjectedStoryboardMemberships,
  detachProjectedTracks,
  replaceProjectedTrackReferences,
  replaceProjectedTrackStoryboards,
  upsertProjectedTrack,
} from "./dataObjects/trackCommands";
import {
  checkEpisodeRevisionVersion,
  snapshotEpisodeBeforeMutation,
} from "./episodeRevisionSnapshot";

/**
 * D-03 projection boundary. A plan is authored once, then projected into the
 * existing episode/storyboard/track aggregate. IDs below are hashes of plan
 * identity, so re-running a plan revision never creates duplicate rows.
 */

export type PlanProjectionMode = "initial" | "patch";

export interface ProjectPlanInput {
  plan: unknown;
  /** Supplying the prior plan makes removal closure explicit for a patch. */
  previousPlan?: unknown;
  episodeId?: string;
  episodeNumber?: number;
  mode?: PlanProjectionMode;
}

export interface PlanInvalidation {
  brief: boolean;
  story: boolean;
  facts: string[];
  anchors: string[];
  shots: string[];
  groups: string[];
  deliverables: string[];
  layers: string[];
  composition: boolean;
}

export interface ProjectionOperationSpec {
  operationKey: string;
  operationType: "plan_projection";
  targetId: string;
  inputHash: string;
  dependsOn: string[];
}

export interface PlanProjectionResult {
  planId: string;
  planRevision: number;
  episodeId: string;
  episodeRevision: number;
  storyboardIds: string[];
  trackIds: string[];
  invalidated: PlanInvalidation;
  operations: ProjectionOperationSpec[];
  reused: boolean;
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function asPlan(input: unknown): CreativePlan | null {
  const parsed = validateCreativePlan(input);
  return parsed.ok ? parsed.value : null;
}

function idsChanged<T extends { id: string }>(before: T[], after: T[]): string[] {
  const oldById = new Map(before.map((item) => [item.id, item]));
  const nextById = new Map(after.map((item) => [item.id, item]));
  const ids = [...new Set([...before.map((item) => item.id), ...after.map((item) => item.id)])];
  return ids.filter((id) => !sameJson(oldById.get(id), nextById.get(id)));
}

function addUnique(target: string[], values: Iterable<string>): void {
  for (const value of values) if (!target.includes(value)) target.push(value);
}

function storyCta(plan: CreativePlan): string | null {
  if (plan.scenario === "comic_drama") return null;
  return plan.story.cta.text;
}

/**
 * Compute dependency closure for a plan replacement. CTA text is a
 * deterministic composition layer and therefore does not invalidate shots or
 * generation groups by itself.
 */
export function computeInvalidation(
  beforeInput: CreativePlan | unknown,
  afterInput: CreativePlan | unknown,
): PlanInvalidation {
  const before = asPlan(beforeInput);
  const after = asPlan(afterInput);
  const empty = (): PlanInvalidation => ({
    brief: false,
    story: false,
    facts: [],
    anchors: [],
    shots: [],
    groups: [],
    deliverables: [],
    layers: [],
    composition: false,
  });
  if (!before || !after) {
    return {
      brief: true,
      story: true,
      facts: [],
      anchors: [],
      shots: after?.shots.map((shot) => shot.id) ?? [],
      groups: after?.groups.map((group) => group.id) ?? [],
      deliverables: after?.deliverables.map((item) => item.id) ?? [],
      layers: [],
      composition: true,
    };
  }

  const result = empty();
  result.brief = !sameJson(before.brief, after.brief);
  const beforeCta = storyCta(before);
  const afterCta = storyCta(after);
  const storyWithoutCta = (plan: CreativePlan) => {
    if (plan.scenario === "comic_drama") return plan.story;
    const { cta: _cta, ...rest } = plan.story;
    return rest;
  };
  const storyBodyChanged = !sameJson(storyWithoutCta(before), storyWithoutCta(after));
  result.story = storyBodyChanged;
  if (beforeCta !== afterCta) {
    result.layers.push("cta_overlay");
    result.composition = true;
  }

  addUnique(result.facts, idsChanged(before.facts, after.facts));
  addUnique(result.anchors, idsChanged(before.anchors, after.anchors));
  addUnique(result.shots, idsChanged(before.shots, after.shots));
  addUnique(result.groups, idsChanged(before.groups, after.groups));
  addUnique(result.deliverables, idsChanged(before.deliverables, after.deliverables));

  const oldScenes = new Map(before.story.scenes.map((scene) => [scene.id, scene]));
  const newScenes = new Map(after.story.scenes.map((scene) => [scene.id, scene]));
  const factIds = new Set(result.facts);
  const changedSceneIds = [...new Set([...oldScenes.keys(), ...newScenes.keys()])].filter(
    (id) => !sameJson(oldScenes.get(id), newScenes.get(id)),
  );
  for (const shot of after.shots) {
    const scene = newScenes.get(shot.sceneId);
    if (
      changedSceneIds.includes(shot.sceneId) ||
      (scene && sceneFactIds(scene).some((id) => factIds.has(id)))
    ) {
      addUnique(result.shots, [shot.id]);
    }
  }

  if (result.brief || result.story) {
    addUnique(
      result.shots,
      after.shots.map((shot) => shot.id),
    );
  }
  const changedShotIds = new Set(result.shots);
  for (const group of after.groups) {
    if (
      group.shotIds.some((id) => changedShotIds.has(id)) ||
      result.anchors.some((id) => group.anchorIds.includes(id))
    ) {
      addUnique(result.groups, [group.id]);
    }
  }
  const changedGroupIds = new Set(result.groups);
  for (const group of after.groups) {
    if (changedGroupIds.has(group.id)) addUnique(result.shots, group.shotIds);
  }
  for (const deliverable of after.deliverables) {
    if (deliverable.requiredShotIds.some((id) => changedShotIds.has(id))) {
      addUnique(result.deliverables, [deliverable.id]);
    }
  }
  if (result.deliverables.length > 0 && result.layers.length === 0) {
    for (const deliverable of after.deliverables) {
      if (result.deliverables.includes(deliverable.id))
        addUnique(result.layers, deliverable.requiredLayers);
    }
  }
  return result;
}

function sceneFactIds(scene: unknown): string[] {
  if (!scene || typeof scene !== "object" || !("factIds" in scene)) return [];
  const factIds = (scene as { factIds?: unknown }).factIds;
  return Array.isArray(factIds) ? factIds.filter((id): id is string => typeof id === "string") : [];
}

/** Patch convenience used by callers that have a typed block patch. */
export function computePlanInvalidation(
  beforeInput: CreativePlan | unknown,
  afterOrPatch: CreativePlan | PlanPatch | unknown,
): PlanInvalidation {
  const before = asPlan(beforeInput);
  if (
    before &&
    afterOrPatch &&
    typeof afterOrPatch === "object" &&
    "ops" in afterOrPatch &&
    "baseRevision" in afterOrPatch
  ) {
    const parsed = validatePlanPatch(afterOrPatch);
    if (parsed.ok) return computeInvalidation(before, applyPlanPatchOps(before, parsed.value));
  }
  return computeInvalidation(beforeInput, afterOrPatch);
}

function stableProjectionId(
  planId: string,
  kind: "storyboard" | "track",
  objectId: string,
): string {
  const digest = createHash("sha256")
    .update(`${planId}\u0000${kind}\u0000${objectId}`)
    .digest("hex");
  return `pp_${kind === "storyboard" ? "sb" : "trk"}_${digest.slice(0, 32)}`;
}

function inputHash(plan: CreativePlan, kind: string, id: string): string {
  return createHash("sha256").update(JSON.stringify({ plan, kind, id })).digest("hex");
}

function storyScene(plan: CreativePlan, sceneId: string): Record<string, unknown> | undefined {
  return plan.story.scenes.find((scene) => scene.id === sceneId) as
    | Record<string, unknown>
    | undefined;
}

function sceneText(scene: Record<string, unknown> | undefined): string {
  if (!scene) return "";
  return typeof scene.summary === "string"
    ? scene.summary
    : typeof scene.description === "string"
      ? scene.description
      : "";
}

function sceneLines(plan: CreativePlan, sceneId: string, lineIds: string[]): string {
  const scene = storyScene(plan, sceneId);
  if (!scene || !Array.isArray(scene.lines)) return "";
  const lines = scene.lines as Array<Record<string, unknown>>;
  return lines
    .filter((line) => lineIds.includes(String(line.id)))
    .map((line) => (typeof line.text === "string" ? line.text : ""))
    .filter(Boolean)
    .join(" ");
}

function projectionMeta(
  plan: CreativePlan,
  kind: string,
  id: string,
  extra: Record<string, unknown>,
) {
  return {
    productionPlanId: plan.planId,
    productionPlanRevision: plan.revision,
    projectionKind: kind,
    projectionId: id,
    ...extra,
  };
}

function metadataOf(row: { videoDesc: unknown }): Record<string, unknown> {
  return row.videoDesc && typeof row.videoDesc === "object" && !Array.isArray(row.videoDesc)
    ? (row.videoDesc as Record<string, unknown>)
    : {};
}

function episodeWorkspace(db: Pick<MarkArtLandDb, "select">, projectId: string) {
  return db
    .select()
    .from(episodeProductionWorkspaces)
    .where(
      and(
        eq(episodeProductionWorkspaces.projectId, projectId),
        eq(episodeProductionWorkspaces.kind, "video_tracks"),
      ),
    )
    .get();
}

function oldProjectionIndex(
  workspace: { structured: Record<string, unknown> } | undefined,
  planId: string,
) {
  const index = workspace?.structured?.productionPlans;
  if (!index || typeof index !== "object" || Array.isArray(index)) return null;
  const entry = (index as Record<string, unknown>)[planId];
  return entry && typeof entry === "object" && !Array.isArray(entry)
    ? (entry as Record<string, unknown>)
    : null;
}

function textArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function resultError(error: unknown): DomainResult<never> {
  return domainFailure(
    "operation_failed",
    error instanceof Error ? error.message : "Plan projection failed",
    {
      retryable: true,
    },
  );
}

class ProjectionAbort extends Error {
  constructor(
    readonly failure: {
      ok: false;
      code: string;
      message: string;
      retryable: boolean;
      details?: unknown;
    },
  ) {
    super(failure.message);
  }
}

function abortIfFailure<T>(result: DomainResult<T>): T {
  if (!result.ok) throw new ProjectionAbort(result);
  return result.value;
}

interface ProjectionGroup {
  id: string;
  shotIds: string[];
  mode: CreativePlan["groups"][number]["mode"];
  targetDurationMs: number;
  anchorIds: string[];
  notes: string;
  implicit: boolean;
}

function groupsForPlan(plan: CreativePlan): DomainResult<ProjectionGroup[]> {
  const covered = new Set<string>();
  const groups: ProjectionGroup[] = [];
  for (const group of plan.groups) {
    if (group.shotIds.some((shotId) => covered.has(shotId))) {
      return domainFailure(
        "invalid_input",
        "A shot cannot belong to more than one generation group",
        {
          details: { groupId: group.id },
        },
      );
    }
    for (const shotId of group.shotIds) covered.add(shotId);
    groups.push({ ...group, implicit: false });
  }
  for (const shot of plan.shots) {
    if (!covered.has(shot.id)) {
      groups.push({
        id: `implicit:${shot.id}`,
        shotIds: [shot.id],
        mode: "reference",
        targetDurationMs: shot.timing.durationMs ?? 3000,
        anchorIds: [],
        notes: "",
        implicit: true,
      });
    }
  }
  return domainSuccess(groups);
}

function durationsForGroup(plan: CreativePlan, group: ProjectionGroup): Map<string, number> {
  const result = new Map<string, number>();
  const missing: string[] = [];
  let used = 0;
  for (const shotId of group.shotIds) {
    const shot = plan.shots.find((candidate) => candidate.id === shotId);
    if (shot?.timing.durationMs !== undefined) {
      result.set(shotId, shot.timing.durationMs);
      used += shot.timing.durationMs;
    } else {
      missing.push(shotId);
    }
  }
  const remaining = Math.max(1, group.targetDurationMs - used);
  const base = missing.length > 0 ? Math.max(1, Math.floor(remaining / missing.length)) : 0;
  let remainder = missing.length > 0 ? remaining - base * missing.length : 0;
  for (const shotId of missing) {
    result.set(shotId, base + (remainder-- > 0 ? 1 : 0));
  }
  return result;
}

function assetKind(
  db: Pick<MarkArtLandDb, "select">,
  projectId: string,
  assetId: string,
): "asset" | "derived_asset" | null {
  if (
    db
      .select({ id: assets.id })
      .from(assets)
      .where(and(eq(assets.projectId, projectId), eq(assets.id, assetId)))
      .get()
  )
    return "asset";
  if (
    db
      .select({ id: derivedAssets.id })
      .from(derivedAssets)
      .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, assetId)))
      .get()
  )
    return "derived_asset";
  return null;
}

function referencesForAnchors(
  db: Pick<MarkArtLandDb, "select">,
  projectId: string,
  plan: CreativePlan,
  anchorIds: string[],
) {
  return anchorIds.flatMap((anchorId) => {
    const anchor = plan.anchors.find((candidate) => candidate.id === anchorId);
    const kind = anchor ? assetKind(db, projectId, anchor.assetId) : null;
    return anchor && kind
      ? [{ assetId: anchor.assetId, anchorId, kind: anchor.kind, assetKind: kind }]
      : [];
  });
}

function projectionOperation(
  plan: CreativePlan,
  kind: "storyboard" | "track",
  id: string,
  dependsOn: string[],
): ProjectionOperationSpec {
  return {
    operationKey: `${plan.planId}:${kind}:${id}`,
    operationType: "plan_projection",
    targetId: id,
    inputHash: inputHash(plan, kind, id),
    dependsOn,
  };
}

/**
 * Project a validated plan into one episode aggregate. All writes, relation
 * updates, and the revision save point happen in one transaction. A group
 * always owns one track and can own many storyboard rows.
 */
export function projectPlan(
  db: MarkArtLandDb,
  context: OperationContext,
  input: ProjectPlanInput,
): DomainResult<PlanProjectionResult> {
  const projectId = context.projectId?.trim();
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const parsed = validateCreativePlan(input.plan);
  if (!parsed.ok) {
    return domainFailure("invalid_input", "creative plan failed schema validation", {
      details: parsed.details,
    });
  }
  const plan = parsed.value;
  for (const anchor of plan.anchors) {
    if (!assetKind(db, projectId, anchor.assetId)) {
      return domainFailure("invalid_relation", "Plan anchor asset does not belong to project", {
        details: { anchorId: anchor.id, assetId: anchor.assetId },
      });
    }
  }
  const previous = input.previousPlan === undefined ? null : asPlan(input.previousPlan);
  if (input.previousPlan !== undefined && !previous) {
    return domainFailure("invalid_input", "previousPlan failed schema validation");
  }
  const grouped = groupsForPlan(plan);
  if (!grouped.ok) return grouped;
  const groups = grouped.value;
  const invalidated = previous
    ? computeInvalidation(previous, plan)
    : computeInvalidation(plan, plan);
  const workspace = episodeWorkspace(db, projectId);
  const indexed = oldProjectionIndex(workspace, plan.planId);

  let episode = input.episodeId
    ? db
        .select()
        .from(scriptEpisodes)
        .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, input.episodeId)))
        .get()
    : undefined;
  if (input.episodeId && !episode)
    return domainFailure("invalid_relation", "Episode does not belong to project");
  if (!episode) {
    const episodeNumber =
      input.episodeNumber ?? plan.deliverables.find((item) => item.episode)?.episode ?? 1;
    episode = db
      .select()
      .from(scriptEpisodes)
      .where(
        and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.episode, episodeNumber)),
      )
      .get();
  }
  const createEpisode = !episode;
  const episodeId = episode?.id ?? newId("sep");
  const episodeNumber =
    episode?.episode ??
    input.episodeNumber ??
    plan.deliverables.find((item) => item.episode)?.episode ??
    1;
  const storyboardIds = plan.shots.map((shot) =>
    stableProjectionId(plan.planId, "storyboard", shot.id),
  );
  const trackIds = groups.map((group) => stableProjectionId(plan.planId, "track", group.id));
  const oldStoryboardIds = new Set([
    ...textArray(indexed?.storyboardIds),
    ...db
      .select({ id: storyboards.id })
      .from(storyboards)
      .where(and(eq(storyboards.projectId, projectId), eq(storyboards.scriptEpisodeId, episodeId)))
      .all()
      .filter(
        (row) =>
          metadataOf(
            db
              .select({ videoDesc: storyboards.videoDesc })
              .from(storyboards)
              .where(eq(storyboards.id, row.id))
              .get() ?? { videoDesc: {} },
          ).productionPlanId === plan.planId,
      )
      .map((row) => row.id),
  ]);
  const oldTrackIds = new Set(textArray(indexed?.trackIds));
  const desiredStoryboardSet = new Set(storyboardIds);
  const desiredTrackSet = new Set(trackIds);
  let episodeRevision = episode
    ? (db
        .select({ version: scriptEpisodes.version })
        .from(scriptEpisodes)
        .where(eq(scriptEpisodes.id, episodeId))
        .get()?.version ?? 0)
    : 0;
  let reused = false;
  const operations: ProjectionOperationSpec[] = [];

  try {
    db.transaction((tx) => {
      const targetEpisode = tx
        .select()
        .from(scriptEpisodes)
        .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
        .get();
      if (!targetEpisode && !createEpisode)
        throw new ProjectionAbort(domainFailure("not_found", "Episode not found"));
      const timestamp = now();
      if (createEpisode) {
        createProjectedScriptEpisode(tx, {
          id: episodeId,
          projectId,
          episode: episodeNumber,
          name: plan.brief.goal,
          content: "",
          structured: { productionPlanId: plan.planId, productionPlanRevision: plan.revision },
          extractState: "idle",
          errorReason: null,
          continuityPolicy: "manual",
          continuityEnforcement: "off",
          version: 0,
          createdAt: timestamp,
          updatedAt: timestamp,
        });
      }

      // A replay of the same indexed plan is a true no-op. Check the episode
      // CAS before returning so an explicit stale version still fails.
      if (!createEpisode && !previous && indexed?.revision === plan.revision) {
        const indexedBoards = textArray(indexed.storyboardIds);
        const indexedTracks = textArray(indexed.trackIds);
        if (
          sameJson(indexedBoards, storyboardIds) &&
          sameJson(indexedTracks, trackIds) &&
          storyboardIds.every((id) =>
            tx
              .select({ id: storyboards.id })
              .from(storyboards)
              .where(
                and(
                  eq(storyboards.projectId, projectId),
                  eq(storyboards.id, id),
                  eq(storyboards.scriptEpisodeId, episodeId),
                ),
              )
              .get(),
          ) &&
          trackIds.every((id) =>
            tx
              .select({ id: videoTracks.id })
              .from(videoTracks)
              .where(
                and(
                  eq(videoTracks.projectId, projectId),
                  eq(videoTracks.id, id),
                  eq(videoTracks.scriptEpisodeId, episodeId),
                ),
              )
              .get(),
          )
        ) {
          const checked = checkEpisodeRevisionVersion(
            tx,
            projectId,
            episodeId,
            context.expectedVersion,
          );
          abortIfFailure(checked);
          episodeRevision = targetEpisode?.version ?? 0;
          reused = true;
          return;
        }
      }

      if (!createEpisode) {
        const snapshot = snapshotEpisodeBeforeMutation(tx, projectId, episodeId, {
          reason: input.mode === "patch" ? "bulk_edit" : "save_point",
          expectedVersion: context.expectedVersion,
          note: `project ${plan.planId} r${plan.revision}`,
        });
        abortIfFailure(snapshot);
        episodeRevision = (targetEpisode?.version ?? 0) + 1;
      } else {
        episodeRevision = 0;
      }

      const currentBoards = tx
        .select()
        .from(storyboards)
        .where(
          and(eq(storyboards.projectId, projectId), eq(storyboards.scriptEpisodeId, episodeId)),
        )
        .all();
      const currentTracks = tx
        .select()
        .from(videoTracks)
        .where(
          and(eq(videoTracks.projectId, projectId), eq(videoTracks.scriptEpisodeId, episodeId)),
        )
        .all();
      let wrote = createEpisode;
      const boardById = new Map(currentBoards.map((row) => [row.id, row]));
      const trackById = new Map(currentTracks.map((row) => [row.id, row]));
      const shotGroup = new Map<string, ProjectionGroup>();
      for (const group of groups) for (const shotId of group.shotIds) shotGroup.set(shotId, group);
      for (const [shotIndex, shot] of plan.shots.entries()) {
        const group = shotGroup.get(shot.id);
        if (!group) continue;
        const refs = referencesForAnchors(tx, projectId, plan, group.anchorIds);
        const scene = storyScene(plan, shot.sceneId);
        const durationMs = durationsForGroup(plan, group).get(shot.id) ?? 3000;
        const storyboardId = stableProjectionId(plan.planId, "storyboard", shot.id);
        const existing = boardById.get(storyboardId);
        if (existing && existing.projectId !== projectId)
          throw new ProjectionAbort(
            domainFailure("invalid_relation", "Stable storyboard id belongs to another project"),
          );
        const reset = invalidated.shots.includes(shot.id) || invalidated.groups.includes(group.id);
        const videoDesc = projectionMeta(plan, "shot", shot.id, {
          sceneId: shot.sceneId,
          groupId: group.id,
          durationMs,
          goal: shot.goal,
          cameraIntent: shot.cameraIntent,
          beforeState: shot.beforeState ?? null,
          afterState: shot.afterState ?? null,
        });
        const boardValues = {
          scriptEpisodeId: episodeId,
          episode: episodeNumber,
          sceneNo: plan.story.scenes.findIndex((candidate) => candidate.id === shot.sceneId),
          order: shotIndex,
          durationSec: durationMs / 1000,
          trackId: stableProjectionId(plan.planId, "track", group.id),
          visualPrompt: [sceneText(scene), shot.action, shot.cameraIntent]
            .filter(Boolean)
            .join(" "),
          videoDesc,
          relatedAssetIds: refs.map((ref) => ref.assetId),
          subtitle: sceneLines(plan, shot.sceneId, shot.lineIds),
          updatedAt: timestamp,
          ...(reset
            ? {
                imagePath: null,
                generationState: "idle",
                failureReason: null,
                audioPath: null,
                audioState: "idle",
                audioError: null,
              }
            : {}),
        };
        const boardRow = {
          id: storyboardId,
          projectId,
          ...boardValues,
          promptStatus: existing?.promptStatus ?? "unauthored",
          imagePath: existing?.imagePath ?? null,
          needsImageGeneration: existing?.needsImageGeneration ?? true,
          generationState: existing?.generationState ?? "idle",
          failureReason: existing?.failureReason ?? null,
          retries: existing?.retries ?? [],
          audioPath: existing?.audioPath ?? null,
          audioState: existing?.audioState ?? "idle",
          audioError: existing?.audioError ?? null,
          blocking: existing?.blocking ?? {},
          createdAt: existing?.createdAt ?? timestamp,
        };
        const boardWrite = upsertProjectedStoryboard(tx, boardRow, reset);
        wrote = boardWrite.changed || wrote;
        const desiredRefs = refs.map((ref) => ({
          assetId: ref.assetId,
          assetKind: ref.assetKind,
        }));
        wrote = replaceProjectedStoryboardAssets(tx, projectId, storyboardId, desiredRefs) || wrote;
        operations.push(
          projectionOperation(
            plan,
            "storyboard",
            shot.id,
            refs.map((ref) => `anchor:${ref.anchorId}`),
          ),
        );
      }

      for (const [groupIndex, group] of groups.entries()) {
        const trackId = stableProjectionId(plan.planId, "track", group.id);
        const existing = trackById.get(trackId);
        const refs = referencesForAnchors(tx, projectId, plan, group.anchorIds);
        const reset =
          invalidated.groups.includes(group.id) ||
          group.shotIds.some((id) => invalidated.shots.includes(id));
        const storyboardIdsForGroup = group.shotIds.map((shotId) =>
          stableProjectionId(plan.planId, "storyboard", shotId),
        );
        const trackValues = {
          scriptEpisodeId: episodeId,
          order: groupIndex,
          storyboardId: storyboardIdsForGroup[0] ?? null,
          prompt:
            group.notes ||
            group.shotIds
              .map((shotId) => plan.shots.find((shot) => shot.id === shotId)?.action ?? "")
              .filter(Boolean)
              .join(" "),
          referenceAssetIds: refs.map((ref) => ref.assetId),
          durationSec: group.targetDurationMs / 1000,
          updatedAt: timestamp,
          ...(reset
            ? {
                storyboardImagePath: null,
                lastFrameImagePath: null,
                selectedCandidateId: null,
                state: "idle",
                failureReason: null,
              }
            : {}),
        };
        const trackRow = {
          id: trackId,
          projectId,
          ...trackValues,
          storyboardImagePath: existing?.storyboardImagePath ?? null,
          lastFrameImagePath: existing?.lastFrameImagePath ?? null,
          model: existing?.model ?? null,
          aspectRatio: existing?.aspectRatio ?? null,
          resolution: existing?.resolution ?? null,
          selectedCandidateId: existing?.selectedCandidateId ?? null,
          state: existing?.state ?? "idle",
          failureReason: existing?.failureReason ?? null,
          audioAssetIds: existing?.audioAssetIds ?? [],
          createdAt: existing?.createdAt ?? timestamp,
        };
        const trackWrite = upsertProjectedTrack(tx, trackRow, reset);
        wrote = trackWrite.changed || wrote;
        wrote =
          replaceProjectedTrackStoryboards(tx, projectId, trackId, storyboardIdsForGroup) || wrote;
        const desiredTrackRefs = refs.map((ref) => ({
          sourceKind: ref.assetKind,
          sourceId: ref.assetId,
          role: ref.kind,
        }));
        wrote = replaceProjectedTrackReferences(tx, projectId, trackId, desiredTrackRefs) || wrote;
        operations.push(
          projectionOperation(
            plan,
            "track",
            group.id,
            group.shotIds.map((shotId) => `shot:${shotId}`),
          ),
        );
      }

      const removedBoards = [...oldStoryboardIds].filter((id) => !desiredStoryboardSet.has(id));
      const removedTracks = [...oldTrackIds].filter((id) => !desiredTrackSet.has(id));
      if (removedTracks.length > 0) {
        detachProjectedTracks(tx, projectId, removedTracks);
        wrote = true;
      }
      if (removedBoards.length > 0) {
        detachProjectedStoryboards(tx, projectId, removedBoards);
        detachProjectedStoryboardMemberships(tx, projectId, removedBoards);
        wrote = true;
      }

      const indexValue = {
        episodeId,
        storyboardIds,
        trackIds,
        shotIds: plan.shots.map((shot) => shot.id),
        groupIds: groups.map((group) => group.id),
        revision: plan.revision,
      };
      const indexWrite = saveProductionProjectionIndex(tx, {
        projectId,
        scriptEpisodeId: episodeId,
        planId: plan.planId,
        indexValue,
        updatedAt: timestamp,
      });
      wrote = indexWrite.changed || wrote;
      if (!wrote && !createEpisode) reused = true;
    });
  } catch (error) {
    if (error instanceof ProjectionAbort) return error.failure as DomainResult<never>;
    return resultError(error);
  }

  return domainSuccess(
    {
      planId: plan.planId,
      planRevision: plan.revision,
      episodeId,
      episodeRevision,
      storyboardIds,
      trackIds,
      invalidated,
      operations,
      reused,
    },
    [],
    { version: episodeRevision, reused },
  );
}

export const projectProductionPlan = projectPlan;
export const projectCreativePlan = projectPlan;
