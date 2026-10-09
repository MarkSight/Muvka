/**
 * 分集连续性的确定性审计 owner：只读核对分集内分镜与视频轨的引用闭包、人物绑定、镜头状态机、
 * 已生成输出的质检证据与快照失效，产出带 determinism 标签的 finding 列表与聚合状态。
 *
 * 数据通道（全部只读）：分镜与轨道的关系族（`storyboards`、`videoTracks`、`storyboardAssets`、
 * `videoTrackStoryboards`、`videoTrackReferences`、`episodeCharacterBindings`）、资产与候选
 * （`assets`、`derivedAssets`、`videoCandidates`、`mediaCandidates`）→ 本模块 → 连续性准入
 * （`continuityAdmission`）、连续性面板与 Agent。
 * 性能/时序：关系族用固定条数的批量读一次取全（分镜、轨道、join 行、引用、绑定、资产、候选），
 * 之后在内存里过滤；item 循环内不再查库，分集有上千镜头也不退化成逐行查询。
 * 边界：不调 provider、视觉模型、ffmpeg 或队列，不写库，也不判断像素级相似度。
 * 不变量：
 *   1. 每条 finding 都带 `deterministic`（可由规范化事实证明）或 `unverifiable`（缺可信证据，
 *      永远不算通过）标签。
 *   2. 聚合状态优先级固定为 blocked > unavailable > unverifiable > warning > pass。
 *   3. 读库或解析失败一律返回 `unavailable`，不抛异常、不返回空列表冒充通过。
 *
 * @see docs/designs/2026-09-21-小说到连续剧视觉一致性闭环.md（D-005、D-007、D-009、D-014～D-016）
 */
import { createHash } from "node:crypto";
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

/** 审计输入：项目与分集 id，两者都要非空才继续；分集归属校验在函数内部做。 */
export type ContinuityAuditInput = {
  projectId: string;
  episodeId: string;
};

/** finding 的定位信息：分镜与轨道可同时出现，`object` 指向被判定有问题的那个对象。 */
type FindingLocation = {
  shotId?: string;
  trackId?: string;
  object?: { kind: ContinuityObjectKind; id: string };
};

/** 记录一条 finding 的内部回调；构造点在 {@link auditEpisodeContinuity} 内部，便于共享去重集合。 */
type AddFinding = (
  code: ContinuityAuditCode,
  status: ContinuityAuditItem["status"],
  location?: FindingLocation,
  details?: Record<string, unknown>,
  /** 额外的 key 片段，让同一 code/目标下的两条不同事实都能报出来。 */
  discriminator?: string,
) => void;

/** 每个审计 code 固定的原因与处置文案：中文界面用 code 走 i18n，这两段英文只在面板的
 * 「技术细节」展开区原样展示，同时给 Agent 与排查提供精确描述；改文案等于改用户可见内容。 */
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
 * 审计一个分集的连续性，返回聚合状态与全部 finding。
 *
 * 关系族只做固定条数的批量读（见文件头）；视觉闭包部分用共享 resolver 重新解析每个分镜与轨道，
 * 并读取已生成的证据（质检 gate 状态、冻结快照、镜头状态）。全程只读。
 *
 * 失败语义：`projectId` 为空、分集不在该项目、`continuityPolicy` 解析失败，或中途任何异常，
 * 都返回单条 `continuity_audit_unavailable` 的 `unavailable` 结果——调用方按「不可用」处理，
 * 不得当成通过（准入侧同样如此）。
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

    // 刻意固定条数的查询计划：每个关系族一次批量读全；item 循环里不再发起任何查询。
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

    // 被 join 行或轨道引用、但不属于本集的分镜也要读出来，才能把它判成悬空/跨项目引用。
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
      // 去重 key 用 NUL 连接各段：字段本身不会含 NUL，所以不同的 code/目标不会拼出同一个 key。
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
    /** 可由规范化事实证明的 finding（关系行、hash、载体证据）。 */
    const add: AddFinding = (code, status, location, details, discriminator) =>
      push(code, status, "deterministic", location, details, discriminator);
    /** 缺少可信证据的 finding；永远不算通过。 */
    const addUnverifiable: AddFinding = (code, status, location, details, discriminator) =>
      push(code, status, "unverifiable", location, details, discriminator);

    // 查询只按 scriptEpisodeId 过滤，不带 projectId，所以这里必须显式核对项目归属。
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
      // 衍生资产被显式选中时，必须已经生成成功且有图；否则下游会继承一个空身份。
      if (
        relation.assetKind === "derived_asset" &&
        (target.generationState !== "succeeded" || !image)
      ) {
        add("continuity_derived_asset_state_conflict", "blocked", location);
      }
    }

    // 同一个人物可能有多行绑定：先收齐再判「映射到多个目标」，单行看不出冲突。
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
      // 衍生绑定必须真的挂在同一个人物的衍生资产上（baseAssetId 对得上）且已生成成功；
      // 只判「行存在」会把错挂的绑定当成有效身份。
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
    // 一个人物映射到多个不同目标 → 无法确定用哪个身份，直接阻断。
    for (const [characterId, rows] of bindingsByCharacter) {
      const targets = new Set(rows.map((row) => `${row.boundAssetKind}:${row.boundAssetId}`));
      if (targets.size > 1) {
        add("continuity_conflicting_binding", "blocked", {
          object: { kind: "asset", id: characterId },
        });
      }
    }

    // 轨道成员：分镜不在本集或轨道不属于本集，都算悬空引用。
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

    // 轨道引用：音频类引用不参与视觉闭包检查，先跳过；其余逐条判角色合法性与目标是否存在。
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
      // 只在该策略下检查前驱产物；排序按 (order, id) 保证同 order 时输出稳定。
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
        // 前驱必须有「属于自己的、已成功、有文件」的选中候选，否则本条无法继承它的尾帧。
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

    // ── 视觉闭包检查 ─────────────────────────────────────────────────────────
    // 以下检查全部只读：复用共享 resolver、已落库的质检证据与冻结快照；不调 provider、视觉模型、
    // ffmpeg 或队列。理由见各函数自己的注释。

    const orderedShots = [...episodeStoryboards].sort(
      (left, right) =>
        left.sceneNo - right.sceneNo || left.order - right.order || left.id.localeCompare(right.id),
    );
    const orderedEpisodeTracks = [...episodeTracks].sort(
      (left, right) => left.order - right.order || left.id.localeCompare(right.id),
    );

    // D-007 镜头状态机：能证明的跳变是确定性 finding，缺结构化状态的旧镜头按不可验证处理。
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

    // D-005 / D-008 逐分镜、逐轨道核对必需引用闭包；解析结果留给后面的载具容量检查复用。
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

    // D-014 / D-015 对已产出结果核对匹配的质检证据与基于 hash 的失效。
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
    // 同一分镜有多条选中候选时取排序后最后一条，即最新创建的那条（按 createdAt，再按 id 稳定排序）。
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
        // 载具容量优先看轨道选中候选的冻结快照，没有才退回轨道自身最后一次快照。
        emitCarrierCapacityFinding(
          add,
          resolution,
          location,
          candidate?.generationSnapshotRef ?? track.generationSnapshotRef,
        );
      }
      // 没有候选也没有轨道快照时没有任何冻结证据可比，跳过失效检查（不是「新鲜」）。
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

    // 天气/时间/服装/伤势目前只能写在自由文本里，无法确定性证明；只要本集存在自由文本描述，
    // 就整体按不可验证报出，而不是装作已核对。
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

/** 类型守卫：基础资产行与衍生资产行形状相近，用 `baseAssetId` 是否存在区分。 */
function isDerivedAsset(
  target: typeof assets.$inferSelect | typeof derivedAssets.$inferSelect,
): target is typeof derivedAssets.$inferSelect {
  return "baseAssetId" in target;
}

/**
 * 镜头状态机 finding（D-007）。校验器能证明的跳变记为确定性；结构化状态缺失或形状不对的
 * 旧镜头属于 legacy 证据，显式标成不可验证，不伪造通过。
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
 * 单个目标的必需引用闭包 finding（D-005、D-008）。
 *
 * 必需材料缺可读媒体或缺不可变 hash → 确定性阻断；resolver 报身份歧义 → 确定性身份阻断；
 * 旧字段兜底（`relatedAssetIds`/`referenceAssetIds`）与不贡献视觉角色的 join 记成
 * 不可验证/不可用，而不是悄悄丢掉。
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
    // `location`/`contentHash` 各自为 null 时的缺失原因要分开报，便于定位是没图还是没索引 hash。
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
    // 旧 JSON 字段兜底：关系确实来自旧字段，无法证明它对应哪次规范化写入。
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
    // 别名/衍生变体命中多个身份 → 无法证明绑定，按身份歧义阻断。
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
    // 上面已按材料报过的同一来源不再重复报，避免同一缺失出两条。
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
 * 把一条已解析事实投影成连续性编译器与载具规划共用的稳定材料 id：
 * `continuityMaterialId` 是编译器内部 `stableId("mat", …)` 的对外投影，两边必须算得一样，
 * 否则载具容量证据对不上实际发送的材料。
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

/**
 * 取必需材料的全部主体 id，去重后排序。
 *
 * 只算 `required` 且非文本模态的引用：文本材料不承担视觉身份，不能用来证明某个主体被带上了。
 * 返回排好序的数组，便于把结果当稳定的审计证据比对。
 */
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
 * 读取目标实际发出的冻结请求；读不出来返回 `null`。
 *
 * 图片快照会多带一个 `projectionDiagnostics` 键，严格 schema 会拒绝，所以只投影
 * `GENERATION_SNAPSHOT_KEYS` 里的已知键再解析（它们不属于请求身份）；快照不可读时不在这里报，
 * 由失效检查按不可验证处理。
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
 * 载具容量证据（D-009、D-015）：证明目标已发出的请求装不下必要的视觉材料。
 *
 * 审计刻意不解析 provider 能力 profile：那会把 worker 的 provider 依赖图拉进来，形成回到自身的环：
 * `continuityAudit` → `workers` → `skills` → `context` → promo 批处理链 → `continuityAdmission` →
 * `continuityAudit`，该环在 import 期就会炸。
 * 生成前规划因此留给生成准入 owner，这里只核对已经发出的请求：`text` 载体、或一个参考都没带的
 * 媒体模式，都不可能承载需要视觉主体的闭包。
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
  // 没有必需视觉材料就没有容量问题，不必读快照。
  if (requiredMedia.length === 0) return;
  const snapshot = parseFrozenSnapshot(snapshotJson);
  if (!snapshot) return;
  const carriedReferences = snapshot.references.length;
  // 非 text 模式且带了参考，就算装下了；只有 text 载体或零参考的媒体请求才是容量不足。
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

/** 一次质检证据查询的定位信息：候选 id + 落盘路径 + 冻结快照引用 + 输入指纹，四者共同决定
 * 证据是否仍然匹配这个候选（缺一项就可能对不上，见 `resolveMediaCandidateGateEvidence`）。 */
type GateEvidenceTarget = {
  candidateKind: "media_candidate" | "video_candidate";
  candidateId: string;
  filePath: string | null;
  generationSnapshotRef: string | null;
  inputFingerprint: string | null;
  location: FindingLocation;
};

/**
 * 查一个已生成候选的质检证据并把结论转成 finding：`fail` → 阻断，`warn`/`unavailable` → 需要确认，
 * 旧格式证据 → 不可验证。查询本身只读，不触发新的质检。
 */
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
 * 把一个已生成输出的质检证据映射成 finding（D-014）。
 *
 * `pass` 与 `manual`（人工批准）算通过；证据带指纹（文件字节 hash + 快照 hash + 策略版本），
 * 与当前候选对不上的运行是 `unavailable`，永远不算通过。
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
 * 一条冻结请求的 hash 失效检查（D-015）。
 *
 * 只比已经产出结果的目标：没有冻结证据就谈不上失效；读模型无法完成的比较报不可验证，
 * 不能当成「新鲜」。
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

/**
 * 构造不可用的审计结果：一条 `continuity_audit_unavailable` 项，状态是 `unavailable`。
 *
 * 失败入口（入参非法、分集不存在、policy 解析失败、中途异常）都走它，保证结果形状一致；
 * 调用方按 `status` 判定，不要把缺 items 当成通过。
 */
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

/**
 * 汇总 finding 列表成单一状态，优先级 blocked > unavailable > unverifiable > warning > pass。
 *
 * 顺序即语义：准入只看这个聚合值加每条项的 determinism 标签，所以「有阻断就绝不能是 pass」。
 * 无 finding 时返回 `pass`，但上层仍要区分「审计真的跑过」与「审计不可用」。
 */
function aggregateStatus(items: ContinuityAuditItem[]): ContinuityAuditResult["status"] {
  if (items.some((item) => item.status === "blocked")) return "blocked";
  if (items.some((item) => item.status === "unavailable")) return "unavailable";
  if (items.some((item) => item.status === "unverifiable")) return "unverifiable";
  if (items.some((item) => item.status === "warning")) return "warning";
  return "pass";
}

/**
 * 生成进度类 finding：它们随正常生成流程出现又消失（缺图被补、前驱有了产物、缺媒体被重绘、
 * 质检门被补跑），不代表新的风险属性。确认记忆刻意不把它们算进指纹——否则确认时与生成后的
 * 审计必然不同（缺图消失、门证据出现），每轮生成后都要重新确认一次，确认记忆形同虚设。
 * 这些 finding 仍然进审计结果与面板展示；`block_deterministic` 档下其中确定性项照常硬阻断，
 * 与指纹无关。唯一例外是门证据的 warn：评估器真的查出了问题，属于真信号，留在指纹里。
 */
const PROGRESS_FINDING_CODES: ReadonlySet<ContinuityAuditCode> = new Set([
  "continuity_missing_image",
  "continuity_derived_asset_state_conflict",
  "continuity_predecessor_output_missing",
  "reference_unavailable",
]);

/**
 * 审计结果的稳定指纹：确认记忆（`script_episodes.continuity_ack`）用它判断「用户看过的
 * finding 是否就是现在这批」。只取定位与判定字段，刻意排除 reason/remediation/details——
 * 文案或证据细节的措辞变化不应作废用户已做的确认；风险属性增减或指向变化必改指纹。
 * 排序后哈希保证 items 顺序不影响结果；不含 `episodeId`，跨入口可复现。
 * 生成进度类 finding（见 {@link PROGRESS_FINDING_CODES}）与「门证据还没跑过」的不可验证项
 * 不参与指纹：确认记忆衡量的是风险属性，不是生成进度。
 */
export function fingerprintContinuityAudit(result: ContinuityAuditResult): string {
  const lines = result.items
    .filter((item) => {
      if (PROGRESS_FINDING_CODES.has(item.code)) return false;
      // 门证据「未跑过/读不到」（unverifiable）是生成进度的一部分；评估器给出 warn 才算真信号。
      if (item.code === "visual_gate_confirmation_required" && item.status === "unverifiable") {
        return false;
      }
      return true;
    })
    .map((item) =>
      [
        item.code,
        item.status,
        item.determinism ?? "",
        item.shotId ?? "",
        item.trackId ?? "",
        item.object?.kind ?? "",
        item.object?.id ?? "",
      ].join("|"),
    );
  lines.sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

/**
 * 判断一条轨道引用是否属于「视觉」范畴：必须「音频源 + 音频角色」同时成立才算音频并跳过检查。
 *
 * 只看其中一个条件会漏判——音频源上挂视觉角色（例如配乐轨引用一张分镜图）仍然要进闭包检查。
 */
function isVisualReference(role: string, sourceKind: string): boolean {
  const audioSource = sourceKind === "audio";
  const audioRole = ["voice_text", "voice_id", "sfx_text", "audio_follow", "voice", "bgm"].includes(
    role,
  );
  return !(audioSource && audioRole);
}

/**
 * 判断角色与来源类型是否相容：角色先按 `SlotRole` 校验，`reference_image` 视作 `identity_ref`。
 *
 * 视频候选只能当 `last_frame` 或 `motion_video`；其余来源必须是 `asset`/`derived_asset`/
 * `storyboard_image`。不相容是确定性阻断，因为这类引用在派发时无法映射成合法的 provider 角色。
 */
function isCompatibleVisualRole(role: string, sourceKind: string): boolean {
  const normalizedRole = role === "reference_image" ? "identity_ref" : role;
  if (!SlotRole.safeParse(normalizedRole).success) return false;
  if (["voice_text", "voice_id", "sfx_text", "audio_follow"].includes(normalizedRole)) return false;
  if (sourceKind === "video_candidate") {
    return normalizedRole === "last_frame" || normalizedRole === "motion_video";
  }
  return ["asset", "derived_asset", "storyboard_image"].includes(sourceKind);
}

/** 把引用来源类型映射成 finding 里 `object.kind` 的取值；未知来源按 `asset` 兜底（配合
 * `referenceTarget` 找不到目标时即报悬空引用）。 */
function objectKindFor(sourceKind: string): ContinuityObjectKind {
  if (sourceKind === "derived_asset") return "derived_asset";
  if (sourceKind === "storyboard_image") return "storyboard";
  if (sourceKind === "video_candidate") return "video_candidate";
  return "asset";
}

/**
 * 按引用来源类型到已经批量读出的 Map 里取目标行；类型不认识或目标不存在返回 `undefined`。
 *
 * 调用方把 `undefined` 判成悬空引用，因此这里不能为了「总能返回点什么」而兜底。
 */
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
