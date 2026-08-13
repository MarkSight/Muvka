import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  episodeCharacterBindings,
  scriptEpisodes,
  storyboardAssets,
  storyboards,
  videoCandidates,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import {
  type ContinuityAuditCode,
  type ContinuityAuditItem,
  type ContinuityAuditResult,
  type ContinuityObjectKind,
  ContinuityPolicy,
  SlotRole,
} from "@markartland/shared";
import { and, eq, inArray, or } from "drizzle-orm";

export type ContinuityAuditInput = {
  projectId: string;
  episodeId: string;
};

type FindingLocation = {
  shotId?: string;
  trackId?: string;
  object?: { kind: ContinuityObjectKind; id: string };
};

const RULE_TEXT: Record<ContinuityAuditCode, { reason: string; remediation: string }> = {
  continuity_missing_image: {
    reason: "A required continuity image is missing.",
    remediation: "Generate or attach the missing image, then run the audit again.",
  },
  continuity_cross_project_reference: {
    reason: "A continuity relation crosses the project boundary.",
    remediation: "Remove the foreign relation and bind an object from this project.",
  },
  continuity_dangling_reference: {
    reason: "A continuity relation points to an object that no longer exists.",
    remediation: "Remove the stale relation or select an existing object.",
  },
  continuity_conflicting_binding: {
    reason: "More than one continuity target is bound to the same character.",
    remediation: "Keep one episode character binding and remove the conflicting rows.",
  },
  continuity_predecessor_output_missing: {
    reason: "The preceding track has no usable selected output.",
    remediation: "Select a completed predecessor output before inheriting continuity.",
  },
  continuity_role_incompatible: {
    reason: "A continuity reference role is incompatible with its source kind.",
    remediation: "Assign a supported visual role or replace the reference source.",
  },
  continuity_derived_asset_state_conflict: {
    reason: "An explicitly selected derived asset has no successful image output.",
    remediation: "Finish the derived asset generation or select an available asset.",
  },
  continuity_weather_unverifiable: {
    reason:
      "Weather continuity is described only by free text and cannot be proven deterministically.",
    remediation: "Review weather continuity explicitly before generation.",
  },
  continuity_time_unverifiable: {
    reason:
      "Time continuity is described only by free text and cannot be proven deterministically.",
    remediation: "Review time continuity explicitly before generation.",
  },
  continuity_clothing_unverifiable: {
    reason:
      "Clothing continuity is described only by free text and cannot be proven deterministically.",
    remediation: "Review clothing continuity explicitly before generation.",
  },
  continuity_injury_unverifiable: {
    reason:
      "Injury continuity is described only by free text and cannot be proven deterministically.",
    remediation: "Review injury continuity explicitly before generation.",
  },
  continuity_audit_unavailable: {
    reason: "The deterministic continuity read model is unavailable.",
    remediation: "Retry after the episode data is available; do not treat this result as a pass.",
  },
};

/**
 * Build the complete deterministic episode audit with a fixed number of bulk
 * reads. Relation tables are loaded once and filtered in memory so an episode
 * with thousands of shots never turns into per-row database queries.
 */
export function auditEpisodeContinuity(
  db: MarkArtLandDb,
  input: ContinuityAuditInput,
): ContinuityAuditResult {
  const episodeId = input.episodeId.trim() || "unknown";
  const projectId = input.projectId.trim();
  if (!projectId || !input.episodeId.trim()) return unavailable(episodeId);

  try {
    const episode = db
      .select()
      .from(scriptEpisodes)
      .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
      .get();
    if (!episode) return unavailable(episodeId);
    const policy = ContinuityPolicy.safeParse(episode.continuityPolicy);
    if (!policy.success) return unavailable(episodeId);

    // Intentionally fixed-size query plan. Every relation family is loaded in
    // one scoped batch; no query is issued from an item loop.
    const episodeStoryboards = db
      .select()
      .from(storyboards)
      .where(eq(storyboards.scriptEpisodeId, episodeId))
      .all();
    const episodeTracks = db
      .select()
      .from(videoTracks)
      .where(eq(videoTracks.scriptEpisodeId, episodeId))
      .all();
    const storyboardIds = new Set(episodeStoryboards.map((row) => row.id));
    const trackIds = new Set(episodeTracks.map((row) => row.id));
    const relations = storyboardIds.size
      ? db
          .select()
          .from(storyboardAssets)
          .where(inArray(storyboardAssets.storyboardId, [...storyboardIds]))
          .all()
      : [];
    const memberships =
      trackIds.size || storyboardIds.size
        ? db
            .select()
            .from(videoTrackStoryboards)
            .where(
              trackIds.size && storyboardIds.size
                ? or(
                    inArray(videoTrackStoryboards.videoTrackId, [...trackIds]),
                    inArray(videoTrackStoryboards.storyboardId, [...storyboardIds]),
                  )
                : trackIds.size
                  ? inArray(videoTrackStoryboards.videoTrackId, [...trackIds])
                  : inArray(videoTrackStoryboards.storyboardId, [...storyboardIds]),
            )
            .all()
        : [];
    const references = trackIds.size
      ? db
          .select()
          .from(videoTrackReferences)
          .where(inArray(videoTrackReferences.videoTrackId, [...trackIds]))
          .all()
      : [];
    const bindings = db
      .select()
      .from(episodeCharacterBindings)
      .where(eq(episodeCharacterBindings.scriptEpisodeId, episodeId))
      .all();

    const referencedStoryboardIds = new Set([
      ...memberships.map((row) => row.storyboardId),
      ...references
        .filter((row) => row.sourceKind === "storyboard_image")
        .map((row) => row.sourceId),
    ]);
    const extraStoryboards = [...referencedStoryboardIds].filter((id) => !storyboardIds.has(id));
    const referencedStoryboards = extraStoryboards.length
      ? db.select().from(storyboards).where(inArray(storyboards.id, extraStoryboards)).all()
      : [];
    const assetIds = new Set([
      ...relations.map((row) => row.assetId),
      ...bindings.flatMap((row) => [row.characterAssetId, row.boundAssetId]),
      ...references
        .filter((row) => row.sourceKind === "asset" || row.sourceKind === "derived_asset")
        .map((row) => row.sourceId),
    ]);
    const allAssets = assetIds.size
      ? db
          .select()
          .from(assets)
          .where(inArray(assets.id, [...assetIds]))
          .all()
      : [];
    const allDerivedAssets = assetIds.size
      ? db
          .select()
          .from(derivedAssets)
          .where(inArray(derivedAssets.id, [...assetIds]))
          .all()
      : [];
    const candidateIds = new Set([
      ...episodeTracks.flatMap((row) => (row.selectedCandidateId ? [row.selectedCandidateId] : [])),
      ...references
        .filter((row) => row.sourceKind === "video_candidate")
        .map((row) => row.sourceId),
    ]);
    const allCandidates = candidateIds.size
      ? db
          .select()
          .from(videoCandidates)
          .where(inArray(videoCandidates.id, [...candidateIds]))
          .all()
      : [];

    const storyboardById = new Map(
      [...episodeStoryboards, ...referencedStoryboards].map((row) => [row.id, row]),
    );
    const assetById = new Map(allAssets.map((row) => [row.id, row]));
    const derivedById = new Map(allDerivedAssets.map((row) => [row.id, row]));
    const candidateById = new Map(allCandidates.map((row) => [row.id, row]));
    const items: ContinuityAuditItem[] = [];
    const seen = new Set<string>();
    const add = (
      code: ContinuityAuditCode,
      status: ContinuityAuditItem["status"],
      location: FindingLocation = {},
    ) => {
      const key = `${code}\u0000${location.shotId ?? ""}\u0000${location.trackId ?? ""}\u0000${location.object?.kind ?? ""}\u0000${location.object?.id ?? ""}`;
      if (seen.has(key)) return;
      seen.add(key);
      items.push({ code, status, episodeId, ...location, ...RULE_TEXT[code] });
    };

    for (const shot of episodeStoryboards) {
      if (shot.projectId !== projectId) {
        add("continuity_cross_project_reference", "blocked", {
          shotId: shot.id,
          object: { kind: "storyboard", id: shot.id },
        });
      }
      if (!shot.imagePath) {
        add("continuity_missing_image", "blocked", {
          shotId: shot.id,
          object: { kind: "storyboard", id: shot.id },
        });
      }
    }

    for (const relation of relations) {
      const location: FindingLocation = {
        shotId: relation.storyboardId,
        object: {
          kind: relation.assetKind === "derived_asset" ? "derived_asset" : "asset",
          id: relation.assetId,
        },
      };
      if (relation.projectId !== projectId) {
        add("continuity_cross_project_reference", "blocked", location);
      }
      const target =
        relation.assetKind === "asset"
          ? assetById.get(relation.assetId)
          : relation.assetKind === "derived_asset"
            ? derivedById.get(relation.assetId)
            : undefined;
      if (!target) {
        add("continuity_dangling_reference", "blocked", location);
        continue;
      }
      if (target.projectId !== projectId) {
        add("continuity_cross_project_reference", "blocked", location);
      }
      const image = target.generatedImagePath ?? target.referenceImagePath;
      if (!image) add("continuity_missing_image", "blocked", location);
      if (
        relation.assetKind === "derived_asset" &&
        (target.generationState !== "succeeded" || !image)
      ) {
        add("continuity_derived_asset_state_conflict", "blocked", location);
      }
    }

    const bindingsByCharacter = new Map<string, typeof bindings>();
    for (const binding of bindings) {
      const current = bindingsByCharacter.get(binding.characterAssetId) ?? [];
      current.push(binding);
      bindingsByCharacter.set(binding.characterAssetId, current);
      const location: FindingLocation = {
        object: {
          kind: binding.boundAssetKind === "derived_asset" ? "derived_asset" : "asset",
          id: binding.boundAssetId,
        },
      };
      if (binding.projectId !== projectId) {
        add("continuity_cross_project_reference", "blocked", location);
      }
      const character = assetById.get(binding.characterAssetId);
      const target =
        binding.boundAssetKind === "asset"
          ? assetById.get(binding.boundAssetId)
          : binding.boundAssetKind === "derived_asset"
            ? derivedById.get(binding.boundAssetId)
            : undefined;
      if (!character || !target) {
        add("continuity_dangling_reference", "blocked", location);
        continue;
      }
      if (character.projectId !== projectId || target.projectId !== projectId) {
        add("continuity_cross_project_reference", "blocked", location);
      }
      if (
        binding.boundAssetKind === "derived_asset" &&
        (!isDerivedAsset(target) ||
          target.baseAssetId !== character.id ||
          target.generationState !== "succeeded" ||
          !(target.generatedImagePath ?? target.referenceImagePath))
      ) {
        add("continuity_derived_asset_state_conflict", "blocked", location);
      }
    }
    for (const [characterId, rows] of bindingsByCharacter) {
      const targets = new Set(rows.map((row) => `${row.boundAssetKind}:${row.boundAssetId}`));
      if (targets.size > 1) {
        add("continuity_conflicting_binding", "blocked", {
          object: { kind: "asset", id: characterId },
        });
      }
    }

    for (const membership of memberships) {
      const target = storyboardById.get(membership.storyboardId);
      const location: FindingLocation = {
        shotId: membership.storyboardId,
        trackId: membership.videoTrackId,
        object: { kind: "storyboard", id: membership.storyboardId },
      };
      if (!target || !trackIds.has(membership.videoTrackId)) {
        add("continuity_dangling_reference", "blocked", location);
      } else if (membership.projectId !== projectId || target.projectId !== projectId) {
        add("continuity_cross_project_reference", "blocked", location);
      }
    }

    for (const reference of references) {
      if (!isVisualReference(reference.role, reference.sourceKind)) continue;
      const kind = objectKindFor(reference.sourceKind);
      const location: FindingLocation = {
        trackId: reference.videoTrackId,
        object: { kind, id: reference.sourceId },
      };
      if (reference.projectId !== projectId) {
        add("continuity_cross_project_reference", "blocked", location);
      }
      if (!isCompatibleVisualRole(reference.role, reference.sourceKind)) {
        add("continuity_role_incompatible", "blocked", location);
      }
      const target = referenceTarget(
        reference.sourceKind,
        reference.sourceId,
        assetById,
        derivedById,
        storyboardById,
        candidateById,
      );
      if (!target) {
        add("continuity_dangling_reference", "blocked", location);
      } else if ("projectId" in target && target.projectId !== projectId) {
        add("continuity_cross_project_reference", "blocked", location);
      }
    }

    if (policy.data === "inherit_previous_output") {
      const orderedTracks = [...episodeTracks].sort(
        (a, b) => a.order - b.order || a.id.localeCompare(b.id),
      );
      for (let index = 1; index < orderedTracks.length; index += 1) {
        const predecessor = orderedTracks[index - 1];
        const current = orderedTracks[index];
        if (!predecessor || !current) continue;
        const selected = predecessor.selectedCandidateId
          ? candidateById.get(predecessor.selectedCandidateId)
          : undefined;
        if (
          !selected ||
          selected.trackId !== predecessor.id ||
          selected.state !== "succeeded" ||
          !selected.filePath
        ) {
          add("continuity_predecessor_output_missing", "blocked", {
            trackId: current.id,
            object: { kind: "video_track", id: predecessor.id },
          });
        }
      }
    }

    const hasFreeText = episodeStoryboards.some(
      (row) => row.visualPrompt.trim() || Object.keys(row.videoDesc).length > 0,
    );
    if (hasFreeText) {
      for (const code of [
        "continuity_weather_unverifiable",
        "continuity_time_unverifiable",
        "continuity_clothing_unverifiable",
        "continuity_injury_unverifiable",
      ] as const) {
        add(code, "unverifiable", { object: { kind: "episode", id: episodeId } });
      }
    }

    return { episodeId, status: aggregateStatus(items), items };
  } catch {
    return unavailable(episodeId);
  }
}

function isDerivedAsset(
  target: typeof assets.$inferSelect | typeof derivedAssets.$inferSelect,
): target is typeof derivedAssets.$inferSelect {
  return "baseAssetId" in target;
}

function unavailable(episodeId: string): ContinuityAuditResult {
  const text = RULE_TEXT.continuity_audit_unavailable;
  return {
    episodeId,
    status: "unavailable",
    items: [
      {
        code: "continuity_audit_unavailable",
        status: "unavailable",
        episodeId,
        object: { kind: "episode", id: episodeId },
        ...text,
      },
    ],
  };
}

function aggregateStatus(items: ContinuityAuditItem[]): ContinuityAuditResult["status"] {
  if (items.some((item) => item.status === "blocked")) return "blocked";
  if (items.some((item) => item.status === "unavailable")) return "unavailable";
  if (items.some((item) => item.status === "unverifiable")) return "unverifiable";
  if (items.some((item) => item.status === "warning")) return "warning";
  return "pass";
}

function isVisualReference(role: string, sourceKind: string): boolean {
  const audioSource = sourceKind === "audio";
  const audioRole = ["voice_text", "voice_id", "sfx_text", "audio_follow", "voice", "bgm"].includes(
    role,
  );
  return !(audioSource && audioRole);
}

function isCompatibleVisualRole(role: string, sourceKind: string): boolean {
  const normalizedRole = role === "reference_image" ? "identity_ref" : role;
  if (!SlotRole.safeParse(normalizedRole).success) return false;
  if (["voice_text", "voice_id", "sfx_text", "audio_follow"].includes(normalizedRole)) return false;
  if (sourceKind === "video_candidate") {
    return normalizedRole === "last_frame" || normalizedRole === "motion_video";
  }
  return ["asset", "derived_asset", "storyboard_image"].includes(sourceKind);
}

function objectKindFor(sourceKind: string): ContinuityObjectKind {
  if (sourceKind === "derived_asset") return "derived_asset";
  if (sourceKind === "storyboard_image") return "storyboard";
  if (sourceKind === "video_candidate") return "video_candidate";
  return "asset";
}

function referenceTarget(
  sourceKind: string,
  sourceId: string,
  assetById: Map<string, typeof assets.$inferSelect>,
  derivedById: Map<string, typeof derivedAssets.$inferSelect>,
  storyboardById: Map<string, typeof storyboards.$inferSelect>,
  candidateById: Map<string, typeof videoCandidates.$inferSelect>,
) {
  if (sourceKind === "asset") return assetById.get(sourceId);
  if (sourceKind === "derived_asset") return derivedById.get(sourceId);
  if (sourceKind === "storyboard_image") return storyboardById.get(sourceId);
  if (sourceKind === "video_candidate") return candidateById.get(sourceId);
  return undefined;
}
