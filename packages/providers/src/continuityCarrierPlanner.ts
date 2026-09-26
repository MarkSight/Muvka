/**
 * 载体决策：为一次生成请求决定用哪种载体送参考素材，纯函数，无副作用。
 *
 * 职责：把逻辑上的参考闭包（`MaterialManifest`）与承载它的 provider 载体分开——一次请求要么走参考
 * 素材、要么走一个通过质检的关键帧、要么走纯文本。输入是 manifest、`CapabilityProfile` 和至多一个
 * 已校验关键帧；不碰数据库、文件系统、网络，不按厂商名分支，不读时钟与随机数。
 *
 * 决策顺序（D-009）：
 * 1. 声明了参考模式且必需闭包装得下 profile 容量时，语义素材（风格/场景/角色/道具）直接按参考图送；
 * 2. 否则，若关键帧过了分镜质检且 `subjectIds` 覆盖全部必需主体，用它当 `first`；同时要求尾帧时走
 *    `first_last`；
 * 3. 否则，没有任何必需媒体的镜头走 `text`；
 * 4. 再不然以稳定错误码失败。带必需视觉主体的镜头绝不降级成纯文本。
 *
 * 边界：`accountEnabled`／`health` 准入属于 `profileResolver`（`account_not_configured`、
 * `health_unknown` 等）；本模块只校验声明过的模式、`exclusiveModePairs` 与容量。`edit`／`extend`
 * 意图不走这里：motion 参考在选模式时等同于普通媒体参考，是否编辑/续写由生成组（D-012）决定。
 *
 * 不变量：`exclusiveModePairs` 在构造上不可能被违反——一个计划只用一个模式，两种会混载体的形态
 * （普通参考素材挨着首/尾帧）同时被 `checkModeMaterialCompatibility` 与帧排空规则拒绝，所以只会
 * 产出参考载体或帧载体之一；`planSuccess` 里的最终合规校验是这条规则的 fail-closed 兜底。
 *
 * 契约由 `__tests__/continuityCarrierPlanner.test.ts` 锁定；消费方见 `productionPromptCompiler`
 * 与 `apps/web/src/lib/server/continuityGenerationAdmission.ts`。
 */
import {
  type CapabilityProfile,
  CapabilityProfileSchema,
  type GenerationMode,
  type MaterialManifest,
  MaterialManifestSchema,
  type MaterialModality,
  type MaterialRef,
  type MaterialSemanticRole,
  type ProductionErrorCode,
  checkModeMaterialCompatibility,
  validateCapabilityProfile,
  validateMaterialManifest,
} from "@markartland/shared";
import { z } from "zod";

// ── 失败码：D-009 与 D-017 在页面、Agent、批量三条路径共用 ──────────────────────

/**
 * 规划失败的稳定错误码（design 失败语义表）：
 * - `reference_unavailable`：某个必需素材没有可读的媒体或 content hash。
 * - `reference_capacity_insufficient`：必需闭包装不下 profile 容量，且没有合格关键帧可承载
 *   （没有参考模式的 profile 参考容量为 0）。
 * - `invalid_input`：结构上不可能的输入（schema 违规、过了门禁的载体却没有实体、必需首帧与已校验
 *   关键帧矛盾，或没有任何声明模式能表达这个 manifest）。
 */
export const CARRIER_PLAN_FAILURE_CODES = [
  "invalid_input",
  "reference_unavailable",
  "reference_capacity_insufficient",
] as const;
/** `CARRIER_PLAN_FAILURE_CODES` 的取值。 */
export type CarrierPlanFailureCode = (typeof CARRIER_PLAN_FAILURE_CODES)[number];

/**
 * 通往共享 `ProductionErrorCode` 闭集的桥：`ProductionResult` 表达不了连续性准入的错误码，
 * 必须返回共享码的消费方（production 编译器）经由这张表转换。必需素材超限在 D-009 之前就报
 * `reference_unavailable`，沿用这个映射才稳定。
 */
const PRODUCTION_CODE_BY_FAILURE: Record<CarrierPlanFailureCode, ProductionErrorCode> = {
  invalid_input: "invalid_input",
  reference_unavailable: "reference_unavailable",
  reference_capacity_insufficient: "reference_unavailable",
};

// ── 载体契约 ──────────────────────────────────────────────────────────────────

/**
 * 作为首帧载体候选的分镜关键帧。`gatePassed` 是分镜质检结论——没过质检的关键帧不能承载任何东西。
 * `contentHash`／`imagePath` 至少要有一个能标识实体：过了质检却没有实体的候选进不了快照（D-013），
 * 所以按 `invalid_input` 拒绝，而不是当成可规划输入。
 */
export const ContinuityKeyframeCandidateSchema = z
  .object({
    /** 分镜 id。 */
    storyboardId: z.string().min(1).max(128),
    /** 关键帧实体 hash；与 `imagePath` 至少给一个。 */
    contentHash: z.string().min(1).max(256).optional(),
    /** 关键帧图片路径；与 `contentHash` 至少给一个。 */
    imagePath: z.string().min(1).max(2000).optional(),
    /** 该帧覆盖的主体 id，最多 50 个。 */
    subjectIds: z.array(z.string().min(1).max(128)).max(50).default([]),
    /** 分镜质检是否通过；没过质检的候选不会被采用。 */
    gatePassed: z.boolean(),
  })
  .strict();
/** 关键帧候选的解析后类型；字段含义见 `ContinuityKeyframeCandidateSchema`。 */
export type ContinuityKeyframeCandidate = z.infer<typeof ContinuityKeyframeCandidateSchema>;

/** 规划器输入：manifest、已准入的 `CapabilityProfile`、至多一个关键帧候选。 */
export const ContinuityCarrierPlannerInputSchema = z.object({
  manifest: MaterialManifestSchema,
  profile: CapabilityProfileSchema,
  keyframe: ContinuityKeyframeCandidateSchema.optional(),
});
/** 规划器入参的调用方视角类型；用 `z.input` 是为了容忍 keyframe 里省略带默认值的字段。 */
export type ContinuityCarrierPlannerInput = z.input<typeof ContinuityCarrierPlannerInputSchema>;

/** 一个必需主体由哪个载体覆盖。 */
export type CarrierCoverage =
  | { subjectId: string; kind: "material"; materialId: string }
  | {
      subjectId: string;
      kind: "keyframe";
      /** 该已校验关键帧所属的分镜。 */
      keyframeId: string;
      /** manifest 里与这个关键帧实体绑定的素材 id（manifest 自带该实体时才有）。 */
      materialId?: string;
    };

/**
 * 可选的裁剪原因码。计划会把这些原因随 `optionalReductions` 带到快照与界面，便于解释
 * 「为什么这张参考图没送出去」。
 */
export const CARRIER_REDUCTION_REASONS = [
  "missing_content_hash",
  "over_capacity",
  "not_carried_by_reference_mode",
  "not_carried_by_frame_mode",
  "text_mode_carries_no_media",
] as const;
/** `CARRIER_REDUCTION_REASONS` 的取值。 */
export type CarrierReductionReason = (typeof CARRIER_REDUCTION_REASONS)[number];

/** 一条被丢下的可选素材。必需素材永不裁剪（D-009）。 */
export interface CarrierPlanReduction {
  materialId: string;
  reason: CarrierReductionReason;
  /** 面向开发者的英文说明；直接进计划负载。 */
  message: string;
}

/**
 * 帧载体为什么不可用——写进失败详情的拒绝原因；`FrameCarrierRejectionReason` 是它的取值。
 */
export const FRAME_CARRIER_REJECTION_REASONS = [
  "frame_mode_not_declared",
  "no_gate_passed_keyframe",
  "keyframe_does_not_cover_required_subjects",
  "required_material_has_no_subject_to_cover",
  "frame_carrier_cannot_cover_audio_material",
  "frame_mode_capacity_insufficient",
  "frame_mode_shape_illegal",
  "required_first_frame_conflicts_with_keyframe",
] as const;
/** `FRAME_CARRIER_REJECTION_REASONS` 的取值。 */
export type FrameCarrierRejectionReason = (typeof FRAME_CARRIER_REJECTION_REASONS)[number];

/** 参考载体为什么不可用——写进失败详情的拒绝原因。 */
export const REFERENCE_CARRIER_REJECTION_REASONS = [
  "reference_mode_not_declared",
  "no_media_material",
  "required_frame_material_not_reference_carried",
  "required_reference_exceeds_capacity",
  "reference_shape_illegal",
] as const;
/** `REFERENCE_CARRIER_REJECTION_REASONS` 的取值。 */
export type ReferenceCarrierRejectionReason = (typeof REFERENCE_CARRIER_REJECTION_REASONS)[number];

/** 占据首帧槽位的已校验关键帧。 */
export interface ContinuityKeyframeCarrier {
  storyboardId: string;
  /** 规划出的关键帧永远是首帧；此前的尾帧按普通素材承载。 */
  role: "first_frame";
  contentHash?: string;
  imagePath?: string;
  subjectIds: string[];
  /** manifest 里同一实体的素材 id（manifest 已带该实体时才有）。 */
  materialId?: string;
}

/** 一次请求的完整载体计划；失败时见 `ContinuityCarrierPlanFailure`。 */
export interface ContinuityCarrierPlan {
  /** 必是 `profile.modes` 之一——不会返回 profile 没声明的模式。 */
  mode: GenerationMode;
  keyframeCarrierUsed: boolean;
  /** 恰在 `keyframeCarrierUsed` 为真时存在，否则为 `null`。 */
  keyframeCarrier: ContinuityKeyframeCarrier | null;
  /** 本次请求保留的 manifest 素材 id，按 `order` 再按 materialId 排序。 */
  selectedMaterialIds: string[];
  /** 必需 subjectId → 覆盖它的载体。 */
  coverage: Record<string, CarrierCoverage>;
  /** 因明确原因丢下的可选素材；必须带进快照与界面诊断。 */
  optionalReductions: CarrierPlanReduction[];
  /** 由关键帧承载、不再单独送参考的必需素材 id。 */
  dischargedByKeyframe: string[];
  /** 本次计划成立所依据的约束说明（英文诊断文本，随负载下发）。 */
  preservedConstraints: string[];
}

/** 规划失败结果。`ok: false` 是判别键，与 `ContinuityCarrierPlanResult` 的联合配套。 */
export interface ContinuityCarrierPlanFailure {
  ok: false;
  code: CarrierPlanFailureCode;
  /** 同一个失败在共享闭集错误码里的表达。 */
  productionCode: ProductionErrorCode;
  message: string;
  /** D-009 失败表：这些失败都不能靠用户确认绕过。 */
  recoverable: false;
  details: Record<string, unknown>;
}

/** 规划结果：成功带计划，失败带错误码与详情。 */
export type ContinuityCarrierPlanResult =
  | { ok: true; value: ContinuityCarrierPlan }
  | ContinuityCarrierPlanFailure;

// ── 模式能力分组 ──────────────────────────────────────────────────────────────

/**
 * H3 系部署用 `fl2va`／`ref2va` 这类部署绑定名公布与
 * `first`／`first_last`／`reference` 相同的能力。两种写法都算声明了该载体，
 * 但规划器只返回 profile 自己声明的那个 id，所以结果永远落在 `profile.modes` 里。
 */
const REFERENCE_MODE_PREFERENCE: readonly GenerationMode[] = ["reference", "ref2va"];
const FIRST_FRAME_MODE_PREFERENCE: readonly GenerationMode[] = ["first", "fl2va"];
const FIRST_LAST_MODE_PREFERENCE: readonly GenerationMode[] = ["first_last", "fl2va"];
const TEXT_MODE_PREFERENCE: readonly GenerationMode[] = ["text"];

/** 首/尾帧语义角色；参考模式不得承载它们，帧模式则必须由帧槽承载。 */
const FRAME_ROLES: ReadonlySet<MaterialSemanticRole> = new Set<MaterialSemanticRole>([
  "first_frame",
  "last_frame",
]);

/** 按偏好顺序取 profile 声明过的第一个模式；一个都没有时返回 `undefined`。 */
function pickMode(
  profile: CapabilityProfile,
  preference: readonly GenerationMode[],
): GenerationMode | undefined {
  return preference.find((mode) => profile.modes.includes(mode));
}

// ── 确定性辅助函数 ────────────────────────────────────────────────────────────

type CapacityCounts = Record<MaterialModality, number>;

/** 各模态占用计数的零值。 */
function emptyCounts(): CapacityCounts {
  return { image: 0, video: 0, audio: 0, text: 0 };
}

/** 文本不占 provider 参考容量。 */
function capacityFor(profile: CapabilityProfile, modality: MaterialModality): number {
  if (modality === "image") return profile.constraints.maxImages;
  if (modality === "video") return profile.constraints.maxVideos;
  if (modality === "audio") return profile.constraints.maxAudios;
  return Number.POSITIVE_INFINITY;
}

/**
 * 判断再加一个该模态的素材是否仍在容量内：该模态没到自己的上限，且三类参考总数没到
 * `maxTotalReferences`。用严格小于是因为 `counts` 记的是已占用数量，新素材要占下一个名额。
 */
function fitsCapacity(
  profile: CapabilityProfile,
  counts: CapacityCounts,
  modality: "image" | "video" | "audio",
): boolean {
  const total = counts.image + counts.video + counts.audio;
  return (
    counts[modality] < capacityFor(profile, modality) &&
    total < profile.constraints.maxTotalReferences
  );
}

/**
 * 按 manifest 的 `order` 排序，同序时按 `materialId` 升序，保证两个内容相同、数组顺序不同的
 * manifest 得到同一个计划（provider 侧编号也因此稳定）。
 */
function sortByOrder(materials: readonly MaterialRef[]): MaterialRef[] {
  return [...materials].sort(
    (a, b) => a.order - b.order || a.materialId.localeCompare(b.materialId),
  );
}

/** 造一条可选素材裁剪记录；`message` 是给开发者的英文说明。 */
function reduction(
  materialId: string,
  reason: CarrierReductionReason,
  message: string,
): CarrierPlanReduction {
  return { materialId, reason, message };
}

/** 造失败结果，顺带填共享错误码与 `recoverable: false`（D-009 失败表）。 */
function failure(
  code: CarrierPlanFailureCode,
  message: string,
  details: Record<string, unknown>,
): ContinuityCarrierPlanFailure {
  return {
    ok: false,
    code,
    productionCode: PRODUCTION_CODE_BY_FAILURE[code],
    message,
    recoverable: false,
    details,
  };
}

/**
 * 给「还不是 manifest 素材」的关键帧用的占位 `MaterialRef`：共享的兼容性校验只认 `MaterialRef`，
 * 帧槽必须出现在它校验的集合里。这个对象不会离开本模块——消费方拿到的是 `keyframeCarrier`。
 */
function checkOnlyFrameRef(keyframe: ContinuityKeyframeCandidate): MaterialRef {
  const ref: MaterialRef = {
    materialId: keyframe.storyboardId,
    modality: "image",
    semanticRole: "first_frame",
    subjectIds: [...keyframe.subjectIds],
    required: true,
    order: 0,
  };
  if (keyframe.contentHash !== undefined) ref.contentHash = keyframe.contentHash;
  return ref;
}

/**
 * 必需 subjectId → 覆盖它的载体。优先级固定：先选中的语义素材（身份/场景/道具/风格…），
 * 再已校验关键帧，最后才是选中的帧语义素材。结果按 subjectId 排序插入，
 * 让两份相同输入永远逐字段相等。
 */
function buildCoverage(input: {
  requiredSubjects: readonly string[];
  selected: readonly MaterialRef[];
  keyframeCarrier: ContinuityKeyframeCarrier | null;
}): Record<string, CarrierCoverage> {
  const coverage: Record<string, CarrierCoverage> = {};
  for (const subjectId of input.requiredSubjects) {
    const material = input.selected.find(
      (item) => !FRAME_ROLES.has(item.semanticRole) && item.subjectIds.includes(subjectId),
    );
    if (material) {
      coverage[subjectId] = { subjectId, kind: "material", materialId: material.materialId };
      continue;
    }
    const carrier = input.keyframeCarrier;
    if (carrier?.subjectIds.includes(subjectId)) {
      coverage[subjectId] = {
        subjectId,
        kind: "keyframe",
        keyframeId: carrier.storyboardId,
        ...(carrier.materialId !== undefined ? { materialId: carrier.materialId } : {}),
      };
      continue;
    }
    const frameMaterial = input.selected.find((item) => item.subjectIds.includes(subjectId));
    if (frameMaterial) {
      coverage[subjectId] = { subjectId, kind: "material", materialId: frameMaterial.materialId };
    }
  }
  return coverage;
}

/**
 * 生成本次计划所依据的约束说明。返回的英文句子是数据而不是注释：它们随计划负载进入快照与
 * 界面诊断，改动文案等于改接口输出，不要顺手翻译。
 */
function preservedConstraints(profile: CapabilityProfile, mode: GenerationMode): string[] {
  return [
    "required material is never reduced; only optional material may be reduced",
    "reference and first/last frame carriers are never mixed in one request",
    "a shot with required visual subjects is never downgraded to text",
    "optional reductions are reported here so they can enter the snapshot and the UI diagnostics",
    `carrier mode ${mode} is declared by profile ${profile.profileId}`,
  ];
}

// ── 三条载体路径 ──────────────────────────────────────────────────────────────

/** 三个载体路径函数共用的输入。 */
interface CarrierPathInput {
  profile: CapabilityProfile;
  /** manifest 素材，按 `order` 再按 materialId 排好序。 */
  ordered: readonly MaterialRef[];
  /** 必需且非文本模态的素材。 */
  requiredMedia: readonly MaterialRef[];
  textMaterials: readonly MaterialRef[];
  keyframe: ContinuityKeyframeCandidate | undefined;
}

type ReferencePathResult =
  | { ok: true; mode: GenerationMode; selected: MaterialRef[]; reductions: CarrierPlanReduction[] }
  | { ok: false; reason: ReferenceCarrierRejectionReason };

/**
 * 参考载体：每个必需素材都作为自己的参考图/视频/音频送，整个必需闭包先占容量，之后可选素材才能
 * 上车——必需素材优先，即使某个可选素材在 manifest 里排在更前面（最终选择会排回 manifest 顺序，
 * provider 侧编号因此稳定）。
 */
function planReferenceCarrier(input: CarrierPathInput): ReferencePathResult {
  const { profile, ordered, requiredMedia, textMaterials } = input;
  const mode = pickMode(profile, REFERENCE_MODE_PREFERENCE);
  if (!mode) return { ok: false, reason: "reference_mode_not_declared" };
  if (!ordered.some((material) => material.modality !== "text")) {
    // 参考模式至少要带一个媒体参考；纯文本 manifest 没有东西可放进参考槽。
    return { ok: false, reason: "no_media_material" };
  }
  if (requiredMedia.some((material) => FRAME_ROLES.has(material.semanticRole))) {
    // 参考模式不得承载首/尾帧（D-009），所以必需帧素材在这里无法被消化。
    return { ok: false, reason: "required_frame_material_not_reference_carried" };
  }

  const counts = emptyCounts();
  for (const material of requiredMedia) {
    if (material.modality === "text") continue;
    if (!fitsCapacity(profile, counts, material.modality)) {
      return { ok: false, reason: "required_reference_exceeds_capacity" };
    }
    counts[material.modality] += 1;
  }

  const reductions: CarrierPlanReduction[] = [];
  const admittedOptional: MaterialRef[] = [];
  // 可选素材的确定性上车规则：按（order, materialId）顺序尝试剩下的容量，先出现的先占最后一个
  // 名额；放不下的每条都带稳定原因记为裁剪，不静默丢弃。
  for (const material of ordered.filter((item) => !item.required)) {
    if (material.modality === "text") continue;
    if (material.contentHash === undefined) {
      reductions.push(
        reduction(
          material.materialId,
          "missing_content_hash",
          "optional material has no content hash and cannot be sent",
        ),
      );
      continue;
    }
    if (FRAME_ROLES.has(material.semanticRole)) {
      reductions.push(
        reduction(
          material.materialId,
          "not_carried_by_reference_mode",
          `${mode} mode must not mix first/last frames into reference materials`,
        ),
      );
      continue;
    }
    if (!fitsCapacity(profile, counts, material.modality)) {
      reductions.push(
        reduction(
          material.materialId,
          "over_capacity",
          `optional ${material.modality} reference exceeds profile capacity`,
        ),
      );
      continue;
    }
    counts[material.modality] += 1;
    admittedOptional.push(material);
  }

  const selected = sortByOrder([...requiredMedia, ...admittedOptional, ...textMaterials]);
  const legality = checkModeMaterialCompatibility(mode, selected);
  if (!legality.ok) return { ok: false, reason: "reference_shape_illegal" };
  return { ok: true, mode, selected, reductions };
}

type FramePathResult =
  | {
      ok: true;
      mode: GenerationMode;
      selected: MaterialRef[];
      discharged: string[];
      carrier: ContinuityKeyframeCarrier;
    }
  | { ok: false; reason: FrameCarrierRejectionReason };

/**
 * 帧载体：只有过了质检、且 `subjectIds` 覆盖全部必需主体的关键帧才能承载闭包，且前提是没有它
 * 证明不了的素材要送。被关键帧覆盖主体的必需参考素材会被「消化」（写进 `discharged`，不静默丢弃）；
 * 没有主体可覆盖的必需素材或音频参考无法证明，直接否决帧路径。
 */
function planFrameCarrier(
  input: CarrierPathInput & { requiredSubjects: readonly string[] },
): FramePathResult {
  const { profile, keyframe, requiredMedia, textMaterials, requiredSubjects } = input;
  if (!keyframe || !keyframe.gatePassed) {
    return { ok: false, reason: "no_gate_passed_keyframe" };
  }
  const requiredLastFrames = requiredMedia.filter(
    (material) => material.semanticRole === "last_frame",
  );
  const requiredFirstFrames = requiredMedia.filter(
    (material) => material.semanticRole === "first_frame",
  );
  const mode =
    requiredLastFrames.length > 0
      ? pickMode(profile, FIRST_LAST_MODE_PREFERENCE)
      : pickMode(profile, FIRST_FRAME_MODE_PREFERENCE);
  if (!mode) return { ok: false, reason: "frame_mode_not_declared" };

  // 必需首帧必须就是那个已校验关键帧：帧槽只放一个实体，hash 不同属调用方自相矛盾，
  // 不是容量问题。
  const boundFrame = requiredFirstFrames.find(
    (material) =>
      material.contentHash !== undefined && material.contentHash === keyframe.contentHash,
  );
  if (requiredFirstFrames.length > 0 && !boundFrame) {
    return { ok: false, reason: "required_first_frame_conflicts_with_keyframe" };
  }

  const frameMaterials: MaterialRef[] = [];
  const discharged: string[] = [];
  for (const material of requiredMedia) {
    if (FRAME_ROLES.has(material.semanticRole)) {
      // 帧语义素材自己就占用帧槽，不靠主体覆盖来消化。
      frameMaterials.push(material);
      continue;
    }
    if (material.modality === "audio") {
      return { ok: false, reason: "frame_carrier_cannot_cover_audio_material" };
    }
    if (material.subjectIds.length === 0) {
      return { ok: false, reason: "required_material_has_no_subject_to_cover" };
    }
    if (!material.subjectIds.every((subjectId) => keyframe.subjectIds.includes(subjectId))) {
      return { ok: false, reason: "keyframe_does_not_cover_required_subjects" };
    }
    discharged.push(material.materialId);
  }
  if (!requiredSubjects.every((subjectId) => keyframe.subjectIds.includes(subjectId))) {
    return { ok: false, reason: "keyframe_does_not_cover_required_subjects" };
  }

  const selected = sortByOrder([...frameMaterials, ...textMaterials]);
  // 关键帧占首帧槽；manifest 自带同实体素材时它就是被选中的那个素材，
  // 不能重复计入 maxImages/maxTotalReferences。
  const extraKeyframeSlot = boundFrame ? 0 : 1;
  const mediaCount =
    selected.filter((material) => material.modality !== "text").length + extraKeyframeSlot;
  const imageCount =
    selected.filter((material) => material.modality === "image").length + extraKeyframeSlot;
  if (
    mediaCount > profile.constraints.maxTotalReferences ||
    imageCount > profile.constraints.maxImages
  ) {
    return { ok: false, reason: "frame_mode_capacity_insufficient" };
  }
  const checkedMaterials = boundFrame ? [...selected] : [checkOnlyFrameRef(keyframe), ...selected];
  const legality = checkModeMaterialCompatibility(mode, checkedMaterials);
  if (!legality.ok) return { ok: false, reason: "frame_mode_shape_illegal" };

  const carrier: ContinuityKeyframeCarrier = {
    storyboardId: keyframe.storyboardId,
    role: "first_frame",
    subjectIds: [...keyframe.subjectIds].sort(),
    ...(keyframe.contentHash !== undefined ? { contentHash: keyframe.contentHash } : {}),
    ...(keyframe.imagePath !== undefined ? { imagePath: keyframe.imagePath } : {}),
    ...(boundFrame ? { materialId: boundFrame.materialId } : {}),
  };
  return { ok: true, mode, selected, discharged, carrier };
}

type TextPathResult = {
  mode: GenerationMode;
  selected: MaterialRef[];
  reductions: CarrierPlanReduction[];
};

/**
 * 文本载体：只在完全没有必需媒体的镜头上用。可选媒体会被裁剪（并记明原因）；任何要求视觉/动态
 * 素材的镜头都到不了这条路径。
 */
function planTextCarrier(input: CarrierPathInput): TextPathResult | undefined {
  const { profile, ordered, requiredMedia, textMaterials } = input;
  if (requiredMedia.length > 0) return undefined;
  const mode = pickMode(profile, TEXT_MODE_PREFERENCE);
  if (!mode) return undefined;
  const reductions = ordered
    .filter((material) => material.modality !== "text")
    .map((material) =>
      reduction(
        material.materialId,
        "text_mode_carries_no_media",
        `${mode} mode carries no media references`,
      ),
    );
  return { mode, selected: sortByOrder(textMaterials), reductions };
}

// ── 规划入口 ──────────────────────────────────────────────────────────────────

/**
 * 规划主流程：先校验输入，再按参考 → 帧 → 文本的顺序试三条路径，全不行才返回失败。
 *
 * 输入校验顺序：先 schema，再「必需素材缺 content hash」（D-011 要求编译前就有可读 hash），
 * 然后共享校验器；结构性 manifest 问题算 `invalid_input`，共享校验器给出的
 * `reference_unavailable` 原样保留。失败详情最多带 20 条 schema issue。
 */
function planInput(input: ContinuityCarrierPlannerInput): ContinuityCarrierPlanResult {
  const parsed = ContinuityCarrierPlannerInputSchema.safeParse(input);
  if (!parsed.success) {
    return failure("invalid_input", "carrier planner input failed contract validation", {
      issues: parsed.error.issues.slice(0, 20).map((issue) => issue.message),
    });
  }
  // 这道准入由规划器自己做，不交给 `validateMaterialManifest`：D-011 要求编译前每个必需素材
  // 都有可读 content hash，而且错误码与详情不能依赖共享校验器的具体实现。
  const missingRequiredHashes = parsed.data.manifest.materials
    .filter((material) => material.required === true && material.contentHash === undefined)
    .map((material) => material.materialId);
  if (missingRequiredHashes.length > 0) {
    return failure("reference_unavailable", "required material has no content hash", {
      materialIds: missingRequiredHashes,
    });
  }
  const manifestResult = validateMaterialManifest(parsed.data.manifest);
  if (!manifestResult.ok) {
    // 结构性 manifest 问题（重复 id/order、角色与模态不匹配）算 `invalid_input`；
    // 共享校验器给出的 `reference_unavailable` 原样保留。
    return failure(
      manifestResult.code === "reference_unavailable" ? "reference_unavailable" : "invalid_input",
      manifestResult.message,
      { ...manifestResult.details, manifestCode: manifestResult.code },
    );
  }
  const profileResult = validateCapabilityProfile(parsed.data.profile);
  if (!profileResult.ok) {
    return failure("invalid_input", profileResult.message, profileResult.details);
  }
  const manifest: MaterialManifest = manifestResult.value;
  const profile = profileResult.value;
  const keyframe = parsed.data.keyframe;

  if (
    keyframe?.gatePassed === true &&
    keyframe.contentHash === undefined &&
    keyframe.imagePath === undefined
  ) {
    return failure(
      "invalid_input",
      "a gate-passed keyframe carrier must carry a content hash or an image path",
      { storyboardId: keyframe.storyboardId },
    );
  }

  const ordered = sortByOrder(manifest.materials);
  const requiredMedia = ordered.filter(
    (material) => material.required && material.modality !== "text",
  );
  const textMaterials = ordered.filter((material) => material.modality === "text");
  const requiredFirstFrames = requiredMedia.filter(
    (material) => material.semanticRole === "first_frame",
  );
  const requiredLastFrames = requiredMedia.filter(
    (material) => material.semanticRole === "last_frame",
  );
  if (requiredFirstFrames.length > 1 || requiredLastFrames.length > 1) {
    return failure(
      "invalid_input",
      "a request cannot carry more than one required first frame and one required last frame",
      {
        firstFrames: requiredFirstFrames.map((material) => material.materialId),
        lastFrames: requiredLastFrames.map((material) => material.materialId),
      },
    );
  }
  const requiredSubjects = [...new Set(requiredMedia.flatMap((m) => m.subjectIds))].sort();

  const pathInput: CarrierPathInput = { profile, ordered, requiredMedia, textMaterials, keyframe };
  const reference = planReferenceCarrier(pathInput);
  if (reference.ok) {
    const plan: ContinuityCarrierPlan = {
      mode: reference.mode,
      keyframeCarrierUsed: false,
      keyframeCarrier: null,
      selectedMaterialIds: reference.selected.map((material) => material.materialId),
      coverage: buildCoverage({
        requiredSubjects,
        selected: reference.selected,
        keyframeCarrier: null,
      }),
      optionalReductions: reference.reductions,
      dischargedByKeyframe: [],
      preservedConstraints: preservedConstraints(profile, reference.mode),
    };
    return planSuccess(plan, requiredSubjects, profile);
  }

  const frame = planFrameCarrier({ ...pathInput, requiredSubjects });
  if (frame.ok) {
    const plan: ContinuityCarrierPlan = {
      mode: frame.mode,
      keyframeCarrierUsed: true,
      keyframeCarrier: frame.carrier,
      selectedMaterialIds: frame.selected.map((material) => material.materialId),
      coverage: buildCoverage({
        requiredSubjects,
        selected: frame.selected,
        keyframeCarrier: frame.carrier,
      }),
      optionalReductions: ordered
        .filter((material) => !material.required && material.modality !== "text")
        .map((material) =>
          reduction(
            material.materialId,
            "not_carried_by_frame_mode",
            `${frame.mode} mode carries only the frame carrier; the validated keyframe covers the required subjects`,
          ),
        ),
      dischargedByKeyframe: frame.discharged,
      preservedConstraints: preservedConstraints(profile, frame.mode),
    };
    return planSuccess(plan, requiredSubjects, profile);
  }

  const text = planTextCarrier(pathInput);
  if (text) {
    const plan: ContinuityCarrierPlan = {
      mode: text.mode,
      keyframeCarrierUsed: false,
      keyframeCarrier: null,
      selectedMaterialIds: text.selected.map((material) => material.materialId),
      coverage: buildCoverage({ requiredSubjects, selected: text.selected, keyframeCarrier: null }),
      optionalReductions: text.reductions,
      dischargedByKeyframe: [],
      preservedConstraints: preservedConstraints(profile, text.mode),
    };
    return planSuccess(plan, requiredSubjects, profile);
  }

  const details: Record<string, unknown> = {
    profileId: profile.profileId,
    declaredModes: [...profile.modes],
    referenceRejection: reference.reason,
    frameRejection: frame.reason,
    requiredMaterialIds: requiredMedia.map((material) => material.materialId),
    requiredSubjects,
    /** 是否提供了过质检的关键帧，不论最终用没用上。 */
    gatePassedKeyframeOffered: keyframe?.gatePassed ?? false,
  };
  if (frame.reason === "required_first_frame_conflicts_with_keyframe") {
    return failure(
      "invalid_input",
      "the validated keyframe is not the required first_frame material of the manifest",
      details,
    );
  }
  if (requiredMedia.length > 0) {
    return failure(
      "reference_capacity_insufficient",
      "the required reference closure cannot be carried by this profile and no qualified keyframe carrier exists",
      details,
    );
  }
  return failure(
    "invalid_input",
    `profile ${profile.profileId} declares no mode able to carry this manifest`,
    details,
  );
}

/** 成功路径共用的收尾校验：必需主体绝不允许没有任何载体。 */
function planSuccess(
  plan: ContinuityCarrierPlan,
  requiredSubjects: readonly string[],
  profile: CapabilityProfile,
): ContinuityCarrierPlanResult {
  const uncovered = requiredSubjects.filter((subjectId) => plan.coverage[subjectId] === undefined);
  if (uncovered.length > 0) {
    return failure(
      "reference_capacity_insufficient",
      "required subjects would reach the provider with no carrier",
      { profileId: profile.profileId, mode: plan.mode, uncoveredSubjects: uncovered },
    );
  }
  return { ok: true, value: plan };
}

/**
 * 规划一次生成请求的载体。纯函数且确定：同一份 manifest、profile 与关键帧永远得到同一个计划，
 * manifest 里素材的数组顺序不影响结果。
 */
export function planContinuityCarriers(
  input: ContinuityCarrierPlannerInput,
): ContinuityCarrierPlanResult {
  return planInput(input);
}
