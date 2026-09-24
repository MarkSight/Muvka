import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  episodeCharacterBindings,
  mediaCandidates,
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
  type ContinuityAuditDeterminism,
  type ContinuityAuditItem,
  type ContinuityAuditResult,
  type ContinuityObjectKind,
  ContinuityPolicy,
  GENERATION_SNAPSHOT_KEYS,
  GenerationSnapshotSchema,
  SlotRole,
} from "@markartland/shared";
import { and, eq, inArray, or } from "drizzle-orm";
import {
  type ContinuityReferenceFact,
  type ContinuityReferenceResolution,
  resolveStoryboardContinuityReferences,
  resolveVideoTrackContinuityReferences,
} from "./continuityResolver";
import {
  type ContinuityStalenessTarget,
  continuityMaterialId,
  resolveContinuityStaleness,
} from "./continuityStaleness";
import {
  type MediaCandidateGateEvidence,
  resolveMediaCandidateGateEvidence,
} from "./mediaCandidates";
import {
  type ShotContinuityIssue,
  validateShotContinuitySequence,
} from "./shotContinuityValidator";

export type ContinuityAuditInput = {
  projectId: string;
  episodeId: string;
};

type FindingLocation = {
  shotId?: string;
  trackId?: string;
  object?: { kind: ContinuityObjectKind; id: string };
};

type AddFinding = (
  code: ContinuityAuditCode,
  status: ContinuityAuditItem["status"],
  location?: FindingLocation,
  details?: Record<string, unknown>,
  /** Extra key part so two facts of the same code/target are both reported. */
  discriminator?: string,
) => void;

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
  ambiguous_identity: {
    reason:
      "A character or derived variant resolves to more than one visual identity, so no binding can be proven.",
    remediation:
      "Resolve the ambiguity first: keep one alias/derived binding per character, then run the audit again.",
  },
  reference_unavailable: {
    reason: "A required visual material has no readable media or no immutable content hash.",
    remediation:
      "Generate or attach the missing image (and index its hash), then run the audit again.",
  },
  reference_capacity_insufficient: {
    reason:
      "The request this target already sent carried the closure with no visual reference carrier.",
    remediation:
      "Pick a model that can carry the required references, reduce the shot's required subjects, or regenerate from a validated keyframe; text never carries a visual identity.",
  },
  continuity_state_conflict: {
    reason: "Shot state or blocking changes without a declared reason across the shot sequence.",
    remediation:
      "Declare the change in the shot's allowedChanges with a story reason, or restore the previous state.",
  },
  continuity_stale: {
    reason:
      "The frozen generation snapshot no longer matches the current visual facts of its target.",
    remediation:
      "Regenerate from the reported upstream frontier node; old outputs and snapshots stay untouched.",
  },
  visual_gate_confirmation_required: {
    reason:
      "The matching visual quality gate is warn or unavailable for the selected output, so a human decision is required.",
    remediation:
      "Review the evidence and confirm explicitly, or regenerate; an unavailable gate is never a pass.",
  },
  candidate_visual_mismatch: {
    reason: "Matching visual gate evidence for the selected output is fail.",
    remediation:
      "Reject the output and regenerate; a mismatching candidate must not become the continuity base.",
  },
  unverifiable_legacy: {
    reason:
      "The row predates normalized joins, shot state or frozen snapshots, so its visual facts cannot be proven.",
    remediation:
      "Review it explicitly or run the explicit repair/backfill before generating; it is never reported as a pass.",
  },
};

/**
 * Build the complete deterministic episode audit with a fixed number of bulk
 * reads for the relation families. Relation tables are loaded once and filtered
 * in memory so an episode with thousands of shots never turns into per-row
 * database queries. Visual-closure checks additionally re-resolve each
 * storyboard/track through the shared continuity resolver and read already
 * generated evidence (delivery gate state, frozen snapshots, shot state); the
 * audit never calls a provider, vision model, ffmpeg or queue, and every
 * finding carries an explicit `deterministic`/`unverifiable` tag.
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
    const push = (
      code: ContinuityAuditCode,
      status: ContinuityAuditItem["status"],
      determinism: ContinuityAuditDeterminism,
      location: FindingLocation | undefined,
      details?: Record<string, unknown>,
      discriminator?: string,
    ) => {
      const place = location ?? {};
      const key = `${code}\u0000${place.shotId ?? ""}\u0000${place.trackId ?? ""}\u0000${place.object?.kind ?? ""}\u0000${place.object?.id ?? ""}\u0000${discriminator ?? ""}`;
      if (seen.has(key)) return;
      seen.add(key);
      items.push({
        code,
        status,
        episodeId,
        determinism,
        ...place,
        ...RULE_TEXT[code],
        ...(details && Object.keys(details).length > 0 ? { details } : {}),
      });
    };
    /** A finding provable from normalized facts (relation rows, hashes, carrier evidence). */
    const add: AddFinding = (code, status, location, details, discriminator) =>
      push(code, status, "deterministic", location, details, discriminator);
    /** A finding that is the absence of trustworthy evidence; never a pass. */
    const addUnverifiable: AddFinding = (code, status, location, details, discriminator) =>
      push(code, status, "unverifiable", location, details, discriminator);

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

    // ── visual closure (D-005 / D-007 / D-009 / D-014 / D-015 / D-016) ──────
    // Every check below is read-only: it re-uses the shared resolver, the
    // already persisted delivery-gate evidence and the frozen snapshots. No
    // provider, vision model, ffmpeg or queue call is made from the audit.

    const orderedShots = [...episodeStoryboards].sort(
      (left, right) =>
        left.sceneNo - right.sceneNo || left.order - right.order || left.id.localeCompare(right.id),
    );
    const orderedEpisodeTracks = [...episodeTracks].sort(
      (left, right) => left.order - right.order || left.id.localeCompare(right.id),
    );

    // D-007 shot state machine: deterministic transitions versus legacy shots
    // that carry no structured state at all.
    const shotValidation = validateShotContinuitySequence(
      orderedShots.map((shot) => ({
        id: shot.id,
        episode: shot.episode,
        sceneNo: shot.sceneNo,
        order: shot.order,
        videoDesc: shot.videoDesc,
        blocking: shot.blocking,
      })),
    );
    for (const issue of shotValidation.issues) {
      emitShotStateIssue(add, addUnverifiable, issue);
    }

    // D-005 / D-008 required closure of every shot and track.
    const shotResolutions = new Map<string, ContinuityReferenceResolution>();
    for (const shot of orderedShots) {
      const resolution = resolveStoryboardContinuityReferences(db, {
        projectId,
        storyboardId: shot.id,
      });
      shotResolutions.set(shot.id, resolution);
      emitClosureFindings(add, addUnverifiable, resolution, {
        shotId: shot.id,
        object: { kind: "storyboard", id: shot.id },
      });
    }
    const trackResolutions = new Map<string, ContinuityReferenceResolution>();
    for (const track of orderedEpisodeTracks) {
      const resolution = resolveVideoTrackContinuityReferences(db, {
        projectId,
        videoTrackId: track.id,
      });
      trackResolutions.set(track.id, resolution);
      emitClosureFindings(add, addUnverifiable, resolution, {
        trackId: track.id,
        object: { kind: "video_track", id: track.id },
      });
    }

    // D-014 / D-015 matching gate evidence and hash-based staleness of every
    // output this episode already produced.
    const selectedStoryboardCandidates = storyboardIds.size
      ? db
          .select()
          .from(mediaCandidates)
          .where(
            and(
              eq(mediaCandidates.projectId, projectId),
              eq(mediaCandidates.targetKind, "storyboard"),
              eq(mediaCandidates.mediaKind, "image"),
              eq(mediaCandidates.selected, true),
              inArray(mediaCandidates.targetId, [...storyboardIds]),
            ),
          )
          .all()
      : [];
    const selectedByStoryboard = new Map<string, (typeof selectedStoryboardCandidates)[number]>();
    for (const candidate of [...selectedStoryboardCandidates].sort(
      (left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id),
    )) {
      selectedByStoryboard.set(candidate.targetId, candidate);
    }
    for (const shot of orderedShots) {
      const candidate = selectedByStoryboard.get(shot.id);
      if (!candidate) continue;
      const location: FindingLocation = {
        shotId: shot.id,
        object: { kind: "storyboard", id: shot.id },
      };
      emitGateFinding(db, projectId, add, addUnverifiable, {
        candidateKind: "media_candidate",
        candidateId: candidate.id,
        filePath: candidate.filePath,
        generationSnapshotRef: candidate.generationSnapshotRef,
        inputFingerprint: candidate.inputFingerprint,
        location,
      });
      const resolution = shotResolutions.get(shot.id);
      if (resolution) {
        emitCarrierCapacityFinding(add, resolution, location, candidate.generationSnapshotRef);
      }
      emitStalenessFinding(db, projectId, add, addUnverifiable, {
        target: { kind: "storyboard", storyboardId: shot.id, candidateId: candidate.id },
        location,
        discriminator: candidate.id,
      });
    }
    for (const track of orderedEpisodeTracks) {
      const candidate = track.selectedCandidateId
        ? candidateById.get(track.selectedCandidateId)
        : undefined;
      const location: FindingLocation = {
        trackId: track.id,
        object: { kind: "video_track", id: track.id },
      };
      if (candidate) {
        emitGateFinding(db, projectId, add, addUnverifiable, {
          candidateKind: "video_candidate",
          candidateId: candidate.id,
          filePath: candidate.filePath,
          generationSnapshotRef: candidate.generationSnapshotRef,
          inputFingerprint: candidate.inputFingerprint,
          location,
        });
      }
      const resolution = trackResolutions.get(track.id);
      if (resolution) {
        emitCarrierCapacityFinding(
          add,
          resolution,
          location,
          candidate?.generationSnapshotRef ?? track.generationSnapshotRef,
        );
      }
      if (candidate || track.generationSnapshotRef) {
        emitStalenessFinding(db, projectId, add, addUnverifiable, {
          target: candidate
            ? { kind: "video_track", videoTrackId: track.id, candidateId: candidate.id }
            : { kind: "video_track", videoTrackId: track.id },
          location,
          discriminator: candidate?.id ?? "track-snapshot",
        });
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
        addUnverifiable(code, "unverifiable", { object: { kind: "episode", id: episodeId } });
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

/**
 * Shot-state-machine finding (D-007). A transition the validator can prove is
 * deterministic; a shot whose structured state is absent or malformed is
 * legacy evidence and stays explicitly unverifiable.
 */
function emitShotStateIssue(
  add: AddFinding,
  addUnverifiable: AddFinding,
  issue: ShotContinuityIssue,
): void {
  const location: FindingLocation = {
    shotId: issue.storyboardId,
    object: { kind: "storyboard", id: issue.storyboardId },
  };
  const details: Record<string, unknown> = { shotIssueCode: issue.code };
  if (issue.predecessorStoryboardId) {
    details.predecessorStoryboardId = issue.predecessorStoryboardId;
  }
  if (issue.field) details.field = issue.field;
  const discriminator = `${issue.code}:${issue.field ?? ""}`;
  if (issue.severity === "unverifiable") {
    addUnverifiable("unverifiable_legacy", "unverifiable", location, details, discriminator);
    return;
  }
  add("continuity_state_conflict", issue.severity, location, details, discriminator);
}

/**
 * Required-closure findings of one target (D-005, D-008). A required fact with
 * no readable media or no immutable hash is a deterministic block; a resolver
 * ambiguity is a deterministic identity block; the legacy fallback (`relatedAssetIds`
 * / `referenceAssetIds`) and a join that contributes no visual role are reported
 * as unverifiable / unavailable rather than silently dropped.
 */
function emitClosureFindings(
  add: AddFinding,
  addUnverifiable: AddFinding,
  resolution: ContinuityReferenceResolution,
  location: FindingLocation,
): void {
  const reported = new Set<string>();
  for (const fact of resolution.references) {
    if (!fact.required) continue;
    const missing =
      fact.location === null ? "media" : fact.contentHash === null ? "content_hash" : null;
    if (missing === null) continue;
    reported.add(fact.sourceId);
    add(
      "reference_unavailable",
      "blocked",
      location,
      {
        sourceKind: fact.sourceKind,
        sourceId: fact.sourceId,
        semanticRole: fact.semanticRole,
        missing,
        required: true,
      },
      `${fact.semanticRole}:${fact.sourceId}`,
    );
  }
  for (const diagnostic of resolution.diagnostics) {
    const discriminator = `${diagnostic.code}:${diagnostic.sourceId}`;
    if (
      diagnostic.code === "legacy_storyboard_assets" ||
      diagnostic.code === "legacy_track_references"
    ) {
      addUnverifiable(
        "unverifiable_legacy",
        "unverifiable",
        location,
        { diagnosticCode: diagnostic.code, sourceId: diagnostic.sourceId },
        discriminator,
      );
      continue;
    }
    if (diagnostic.code === "ambiguous_binding") {
      add(
        "ambiguous_identity",
        "blocked",
        location,
        { diagnosticCode: diagnostic.code, sourceId: diagnostic.sourceId },
        discriminator,
      );
      continue;
    }
    if (
      (diagnostic.code === "reference_unavailable" ||
        diagnostic.code === "unsupported_reference") &&
      !reported.has(diagnostic.sourceId)
    ) {
      reported.add(diagnostic.sourceId);
      add(
        "reference_unavailable",
        "blocked",
        location,
        { diagnosticCode: diagnostic.code, sourceId: diagnostic.sourceId },
        discriminator,
      );
    }
  }
}

/**
 * Project one resolved fact onto the stable material id the continuity
 * compiler and the carrier planner speak about (`continuityMaterialId` is the
 * exported projection of the compiler's `stableId("mat", …)`).
 */
function auditMaterialId(reference: ContinuityReferenceFact): string {
  return continuityMaterialId({
    sourceKind: reference.sourceKind,
    sourceId: reference.sourceId,
    revision: reference.revision,
    contentHash: reference.contentHash,
    semanticRole: reference.semanticRole,
  });
}

function requiredAuditSubjects(references: readonly ContinuityReferenceFact[]): string[] {
  return [
    ...new Set(
      references.flatMap((reference) =>
        reference.required && reference.modality !== "text" ? reference.subjectIds : [],
      ),
    ),
  ].sort();
}

/**
 * Read the frozen request a target actually sent. Image snapshots carry an
 * extra `projectionDiagnostics` key that the strict schema rejects, so only
 * schema-known keys are projected before parsing (they are not request
 * identity); an unreadable snapshot yields nothing here and is reported by the
 * staleness check instead.
 */
function parseFrozenSnapshot(snapshotJson: string) {
  try {
    const parsed: unknown = JSON.parse(snapshotJson);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const known: Record<string, unknown> = {};
    const knownKeys = new Set(GENERATION_SNAPSHOT_KEYS);
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (knownKeys.has(key)) known[key] = value;
    }
    const result = GenerationSnapshotSchema.safeParse(known);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

/**
 * Carrier-capacity evidence (D-009, D-015). The audit deliberately does not
 * resolve a provider capability profile: doing so would import the worker's
 * provider graph, which closes a module cycle
 * (`continuityAudit → workers → skills → context → promoBatchOrchestrator →
 * promoBatchCommands → promoClipPipeline → continuityAdmission → continuityAudit`)
 * that breaks import-time evaluation. Pre-generation planning therefore stays
 * with the generation admission owner, and this check proves the carrier of the
 * request the target already sent: a `text` carrier, or a media mode that sent
 * no reference at all, cannot have carried a closure that requires visual
 * subjects.
 */
function emitCarrierCapacityFinding(
  add: AddFinding,
  resolution: ContinuityReferenceResolution,
  location: FindingLocation,
  snapshotJson: string | null,
): void {
  if (!snapshotJson) return;
  const requiredMedia = resolution.references.filter(
    (reference) => reference.required && reference.modality !== "text",
  );
  if (requiredMedia.length === 0) return;
  const snapshot = parseFrozenSnapshot(snapshotJson);
  if (!snapshot) return;
  const carriedReferences = snapshot.references.length;
  if (snapshot.mode !== "text" && carriedReferences > 0) return;
  add(
    "reference_capacity_insufficient",
    "blocked",
    location,
    {
      carrierMode: snapshot.mode,
      carrierReferenceCount: carriedReferences,
      snapshotId: snapshot.snapshotId,
      profileId: snapshot.profileRef.profileId,
      requiredMaterialIds: requiredMedia.map((reference) => auditMaterialId(reference)),
      requiredSubjects: requiredAuditSubjects(resolution.references),
    },
    snapshot.snapshotId,
  );
}

type GateEvidenceTarget = {
  candidateKind: "media_candidate" | "video_candidate";
  candidateId: string;
  filePath: string | null;
  generationSnapshotRef: string | null;
  inputFingerprint: string | null;
  location: FindingLocation;
};

function emitGateFinding(
  db: MarkArtLandDb,
  projectId: string,
  add: AddFinding,
  addUnverifiable: AddFinding,
  input: GateEvidenceTarget,
): void {
  const gate = resolveMediaCandidateGateEvidence(db, {
    projectId,
    candidateKind: input.candidateKind,
    candidateId: input.candidateId,
    filePath: input.filePath,
    generationSnapshotRef: input.generationSnapshotRef,
    inputFingerprint: input.inputFingerprint,
  });
  emitGateEvidence(add, addUnverifiable, gate, input);
}

/**
 * Matching visual-gate evidence of one already generated output (D-014). The
 * evidence is fingerprinted (body hash + snapshot hash + policy version), so a
 * run that does not match the current body is `unavailable`, never a pass.
 */
function emitGateEvidence(
  add: AddFinding,
  addUnverifiable: AddFinding,
  gate: MediaCandidateGateEvidence,
  input: GateEvidenceTarget,
): void {
  if (gate.status === "pass" || gate.status === "manual") return;
  const details: Record<string, unknown> = {
    candidateKind: input.candidateKind,
    candidateId: input.candidateId,
    gateStatus: gate.status,
    gateStale: gate.stale,
    runId: gate.runId,
    policyVersion: gate.policyVersion,
    evidenceVersion: gate.evidenceVersion,
  };
  if (gate.status === "fail") {
    add("candidate_visual_mismatch", "blocked", input.location, details, input.candidateId);
    return;
  }
  if (gate.status === "warn") {
    addUnverifiable(
      "visual_gate_confirmation_required",
      "warning",
      input.location,
      details,
      input.candidateId,
    );
    return;
  }
  if (gate.status === "unavailable") {
    addUnverifiable(
      "visual_gate_confirmation_required",
      "unverifiable",
      input.location,
      details,
      input.candidateId,
    );
    return;
  }
  addUnverifiable(
    "unverifiable_legacy",
    "unverifiable",
    input.location,
    details,
    input.candidateId,
  );
}

/**
 * Hash-based staleness of one frozen request (D-015). Only targets that
 * already produced an output are compared: with no frozen evidence there is
 * nothing that could be stale, and a comparison the read model cannot complete
 * is reported unverifiable instead of fresh.
 */
function emitStalenessFinding(
  db: MarkArtLandDb,
  projectId: string,
  add: AddFinding,
  addUnverifiable: AddFinding,
  input: {
    target: ContinuityStalenessTarget;
    location: FindingLocation;
    discriminator: string;
  },
): void {
  const comparison = resolveContinuityStaleness(db, {
    projectId,
    target: input.target,
  });
  if (comparison.status === "fresh") return;
  const details: Record<string, unknown> = {
    stalenessReasons: [...comparison.reasons],
    snapshotId: comparison.snapshotId,
    snapshotIntegrity: comparison.snapshotIntegrity,
    changedMaterialIds: [...comparison.changedMaterialIds],
    removedMaterialIds: [...comparison.removedMaterialIds],
    addedMaterialIds: [...comparison.addedMaterialIds],
    regenerationFrontier: comparison.regenerationFrontier.map((node) => ({
      kind: node.kind,
      id: node.id,
    })),
  };
  if (comparison.status === "stale") {
    add("continuity_stale", "warning", input.location, details, input.discriminator);
    return;
  }
  addUnverifiable(
    "unverifiable_legacy",
    "unverifiable",
    input.location,
    details,
    input.discriminator,
  );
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
        determinism: "unverifiable",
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
