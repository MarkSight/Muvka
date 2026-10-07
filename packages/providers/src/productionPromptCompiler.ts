/**
 * 生产请求的唯一纯编译器：把 planSlice、素材清单（manifest）与能力 profile 编译成 provider 请求体和冻结快照。
 *
 * 输入输出：素材本体不进计划，跨这条边界的只有稳定 id、内容 hash、职责与顺序；输出的 `body` 是 provider
 *   形状的语义体，媒体位置由更外层解析。
 * 不变量：模式与素材选择是一个「决策」——由载体规划器通过 `carrierPlan` 给定，或由本编译器运行
 *   `carrierPlanner` 得到。编译器只按 manifest、profile 与声明的 `mode` 校验这个决策，绝不重新推导；
 *   两者都不传时走 legacy 路径（按 manifest 有无媒体推断模式、按容量优先选材），并在结果里标出该来源。
 * 快照：`snapshotId` 与 `canonicalHash` 由请求内容派生，同一请求重编译不变，是重放与去重的依据。
 */

import {
  type CapabilityProfile,
  CapabilityProfileSchema,
  type GenerationMode,
  type GenerationSnapshot,
  type MaterialManifest,
  type MaterialRef,
  type PlanSlice,
  PlanSliceSchema,
  type ProductionResult,
  type PromptStage,
  type SnapshotContinuity,
  type SnapshotReference,
  checkModeMaterialCompatibility,
  computeSnapshotCanonicalHash,
  defaultStableHash,
  productionError,
  productionOk,
  validateMaterialManifest,
} from "@markartland/shared";
import {
  type CarrierCoverage,
  type ContinuityCarrierPlan,
  type ContinuityKeyframeCandidate,
  type ContinuityKeyframeCarrier,
  planContinuityCarriers,
} from "./continuityCarrierPlanner.js";

/**
 * 人工锁定的提示词：`locked` 为 true 时，编译结果必须与 `text` 逐字一致，否则以 `invalid_input` 失败，
 * 不覆盖用户手改过的内容。
 */
export interface ManualPromptLock {
  text: string;
  locked: boolean;
}

/** 编译器自行运行载体规划器时（D-009）要传的 planner 输入。 */
export interface ContinuityCarrierPlannerOptions {
  /** 作为首帧载体候选的分镜关键帧；只有通过 gate 的候选才会随请求发出。 */
  keyframe?: ContinuityKeyframeCandidate;
}

/**
 * 编译选项。除 `carrierPlan`/`carrierPlanner` 外都可省略，缺省值见 `compileInput` 里的取值处。
 *
 * `targetDurationMs` 单位毫秒，必须落在所选 profile 的时长区间内；发往 provider 的秒数由编译器换算。
 * `generateAudio` 只在 profile 声明音频为 `optional` 时起作用（`always` 直接开）。
 */
export interface ProductionPromptCompilerOptions {
  planRef?: { planId: string; revision: number };
  groupId?: string;
  mode?: GenerationMode;
  targetDurationMs?: number;
  aspectRatio?: string | null;
  resolution?: string | null;
  generateAudio?: boolean;
  seed?: string | null;
  skillRef?: string;
  negative?: string;
  /**
   * `creative_instruction` 阶段是否把 `Reference bindings:`（materialId 清单）写进模型文本，默认 `listed`。
   * ComfyUI 传输传 `omit`：它不理解这些内部 id，只会把它们当成要朗读或绘制的文字
   * （2026-10-07：H3 在提示词末尾带这段清单时人物开口说话）。素材本身仍随请求发出，不受影响。
   */
  referenceBindings?: "listed" | "omit";
  manualPrompt?: ManualPromptLock;
  /**
   * 已由 `planContinuityCarriers` 决策好的 D-009 载体计划。传入后编译器绝不再按「manifest 里有没有媒体」
   * 推断模式或选材：它只把计划与 manifest/profile/`mode` 对照校验，然后照计划编译。端口形状的入口
   * `compileProductionRequest` 也要透传这个字段。
   */
  carrierPlan?: ContinuityCarrierPlan;
  /**
   * 只给 planner 输入、不直接给计划：编译器自己拿 manifest、profile 与至多一个已校验关键帧运行
   * `planContinuityCarriers`，再编译它返回的计划。与 `carrierPlan` 互斥；planner 失败时按计划里的
   * `productionCode` 返回失败。
   */
  carrierPlanner?: ContinuityCarrierPlannerOptions;
}

/** 一条可选素材被削减的记录，用于向调用方解释「为什么少发了」。 */
export interface OptionalReduction {
  materialId?: string;
  field?: string;
  /** 机器可读的削减原因（英文短句），会逐字进约束文本与快照；规划器给解释时与 `message` 同时存在。 */
  reason: string;
  /** 载体规划器给出的解释（D-009）；编译器自己的削减没有这条。 */
  message?: string;
  /** 谁做的削减：载体规划器还是本编译器。 */
  source?: "carrier_plan" | "compiler";
}

/**
 * 载体决策的来源：
 * - `carrier_plan`：由 D-009 计划（入参 `carrierPlan`，或在这里运行 `carrierPlanner`）决定模式、选材与覆盖。
 * - `compiler_legacy`：没给计划，编译器走 legacy 路径——按 manifest 里有无媒体推断模式、按容量优先选材。
 *   这时 `coverage` 是按实际选中的素材投影出来的，不是规划器的决策。
 */
export type CarrierDecisionSource = "carrier_plan" | "compiler_legacy";

/**
 * 一次编译请求的 D-009 连续性事实。每个结果都带这个结构，让下游读同一份形状；
 * `source` 说明这是规划器的决策还是编译器回退到容量路径的结果。
 */
export interface CompiledContinuity {
  source: CarrierDecisionSource;
  /** 实际选定的模式，一定是 `profile.modes` 里的一个。 */
  mode: GenerationMode;
  /** 是否使用了已校验的关键帧载体。 */
  keyframeCarrierUsed: boolean;
  /** 必需 subjectId → 实际承载它的载体。 */
  coverage: Record<string, CarrierCoverage>;
  /** 必需素材声明过的 subject id，已排序。 */
  requiredSubjects: string[];
  /** 由已校验关键帧代为承载、不必再单独发参考的必需素材 id。 */
  dischargedByKeyframe: string[];
  /**
   * 实际发出的已校验关键帧及其承担的角色。它的 `imagePath` 只是传输位置，
   * 永远不进快照身份：快照只记该载体的内容 hash。
   */
  keyframeCarrier: ContinuityKeyframeCarrier | null;
}

/** 编译结果：provider 请求体、提示词、冻结快照，以及给调用方的诊断信息。 */
export interface CompiledRequest {
  /** provider 形状的语义体；媒体位置由更外层（E/B）解析。 */
  body: Record<string, unknown>;
  /** 最终提示词，与快照里的 `prompt.final` 一致。 */
  prompt: string;
  /** 负向提示；`h3_rewrite` 阶段没有这个输入，此时结果里不出现该字段。 */
  negative?: string;
  /** 本次请求实际使用的模式（给了计划就绝不重新推断）。 */
  mode: GenerationMode;
  /** 本次请求精确的素材顺序与 vendor 角色，与快照 `references` 同一份。 */
  references: SnapshotReference[];
  /** D-009 事实：决策来源、必需 subject 的覆盖、关键帧代偿。 */
  continuity: CompiledContinuity;
  /** 本次编译遵守的约束说明（文本，用于审计与调试）。 */
  preservedConstraints: string[];
  /** 可选素材的削减记录；必需素材不会出现在这里，缺必需素材直接编译失败。 */
  optionalReductions: OptionalReduction[];
  /** 冻结快照，含内容派生的 `canonicalHash`。 */
  snapshot: GenerationSnapshot;
}

/** 编译入口的输入：计划切片 + 素材清单 + 能力 profile，外加可选编译选项。 */
export interface ProductionPromptCompilerInput extends ProductionPromptCompilerOptions {
  planSlice: PlanSlice;
  manifest: MaterialManifest;
  profile: CapabilityProfile;
}

type MaterialWithIndex = { material: MaterialRef; index: number };

/**
 * 语义上「描绘某个参考主体」的角色集合。`prop`（D-008）与 identity/scene/style 同属图像语义：
 * 它的角色会原样带进编译后的 references，绝不被改写成 `identity`。
 */
const IMAGE_ROLES = new Set([
  "identity",
  "style",
  "scene",
  "prop",
  "product_reference",
  "gameplay_evidence",
  "first_frame",
  "last_frame",
]);

function contentType(material: MaterialRef): "image" | "video" | "audio" | "text" {
  return material.modality;
}

/**
 * 素材 → vendor provider 角色的映射。首帧/末帧按语义角色优先判定（与模态无关），
 * 其余按模态落到 `reference_audio`/`reference_video`/`reference_image`；文字素材也会落到
 * `reference_image`，实际只对非文字素材调用。
 */
function providerRole(material: MaterialRef): string {
  if (material.semanticRole === "first_frame") return "first_frame";
  if (material.semanticRole === "last_frame") return "last_frame";
  if (material.modality === "audio") return "reference_audio";
  if (material.modality === "video") return "reference_video";
  return "reference_image";
}

/**
 * 按 `order` 升序排素材，`order` 相同再按 `materialId` 字典序，保证同一 manifest 每次编译顺序一致。
 */
function orderedMaterials(manifest: MaterialManifest): MaterialWithIndex[] {
  return manifest.materials
    .map((material, index) => ({ material, index }))
    .sort(
      (a, b) =>
        a.material.order - b.material.order ||
        a.material.materialId.localeCompare(b.material.materialId),
    );
}

/**
 * legacy 路径按素材推断模式：有首帧和末帧是 `first_last`，只有其一是 `first`/`last`，
 * 否则只要有非文字素材就是 `reference`，全是文字素材才是 `text`。只在不传计划时使用。
 */
function modeFromMaterials(materials: readonly MaterialRef[]): GenerationMode {
  const hasFirst = materials.some((material) => material.semanticRole === "first_frame");
  const hasLast = materials.some((material) => material.semanticRole === "last_frame");
  if (hasFirst && hasLast) return "first_last";
  if (hasFirst) return "first";
  if (hasLast) return "last";
  if (materials.some((material) => material.modality !== "text")) return "reference";
  return "text";
}

/** 该模态在 profile 里的参考数量上限；文字素材不占参考名额，返回 `Infinity`。 */
function maxForMaterial(profile: CapabilityProfile, material: MaterialRef): number {
  if (material.modality === "image") return profile.constraints.maxImages;
  if (material.modality === "video") return profile.constraints.maxVideos;
  if (material.modality === "audio") return profile.constraints.maxAudios;
  return Number.POSITIVE_INFINITY;
}

// ── 载体决策（D-009）：模式与选材是输入，不是猜出来的 ──────────────────────────────

/**
 * 后续编译消费的决策结果。
 *
 * `keyframeReference` 是已校验关键帧载体在「没有 manifest 素材绑定同一素材体」时追加的唯一快照条目；
 * `coverage` 绝不展开成逐 subject 的参考项。
 */
interface CarrierDecision {
  mode: GenerationMode;
  selected: MaterialRef[];
  reductions: OptionalReduction[];
  continuity: CompiledContinuity;
  keyframeReference: SnapshotReference | null;
  /** 计划承诺过的 D-009 约束，原样附加到编译结果。 */
  planConstraints: string[];
}

/** 必需媒体素材声明过的 subject id，去重后排序。 */
function requiredSubjectsOf(materials: readonly MaterialRef[]): string[] {
  const subjects = new Set<string>();
  for (const material of materials) {
    if (!material.required || material.modality === "text") continue;
    for (const subjectId of material.subjectIds) subjects.add(subjectId);
  }
  return [...subjects].sort();
}

/**
 * 只用于 legacy 路径：编译器自己的选材过程只认「素材载体」这一种，给不出别的覆盖信息。
 * 走规划器的请求其 coverage 由规划器提供。
 *
 * 同一 subject 被多个素材声明时取排序在前的那个（`selected` 已按 order 排好）。
 */
function coverageFromMaterials(selected: readonly MaterialRef[]): Record<string, CarrierCoverage> {
  const coverage: Record<string, CarrierCoverage> = {};
  for (const material of selected) {
    if (material.modality === "text") continue;
    for (const subjectId of material.subjectIds) {
      if (coverage[subjectId] !== undefined) continue;
      coverage[subjectId] = { subjectId, kind: "material", materialId: material.materialId };
    }
  }
  return coverage;
}

/**
 * 未被素材绑定的关键帧载体在快照里的顺序号。
 *
 * manifest 声明了 first_frame 时沿用其中最小的 order（帧要落在帧的位置上）；否则取一个没有已选素材占用的
 * 序号，避免与已发素材撞号或把它们重新编号。
 */
function keyframeReferenceOrder(
  manifest: MaterialManifest,
  selected: readonly MaterialRef[],
): number {
  const declared = manifest.materials
    .filter((material) => material.semanticRole === "first_frame")
    .map((material) => material.order);
  if (declared.length > 0) return Math.min(...declared);
  const used = new Set(selected.map((material) => material.order));
  if (!used.has(0)) return 0;
  let highest = 0;
  for (const order of used) highest = Math.max(highest, order);
  return highest + 1;
}

/**
 * 把必需 subject 的覆盖情况与载体来源写成 preservedConstraints 文本：
 * 「这个 subject 由素材 M / 关键帧 K 承载」与机器可读的 `continuity` 并列，方便人工审计。
 */
function carrierConstraints(decision: CarrierDecision): string[] {
  const { continuity } = decision;
  const lines = [
    continuity.source === "carrier_plan"
      ? `carrier mode ${continuity.mode} and material selection came from the D-009 carrier plan, never from scanning the manifest for media`
      : `carrier mode ${continuity.mode} was inferred by the compiler from manifest media (legacy path: pass carrierPlan or carrierPlanner for a D-009 decision)`,
  ];
  const subjects = [...continuity.requiredSubjects];
  if (subjects.length > 0) {
    lines.push(`required subjects preserve a carrier: ${subjects.join(", ")}`);
  }
  for (const subjectId of Object.keys(continuity.coverage).sort()) {
    const coverage = continuity.coverage[subjectId];
    if (coverage === undefined) continue;
    lines.push(
      coverage.kind === "keyframe"
        ? `required subject ${subjectId} is carried by validated keyframe ${coverage.keyframeId}`
        : `required subject ${subjectId} is carried by material ${coverage.materialId}`,
    );
  }
  if (continuity.dischargedByKeyframe.length > 0) {
    lines.push(
      `required materials discharged by the validated keyframe: ${continuity.dischargedByKeyframe.join(", ")}`,
    );
  }
  if (continuity.keyframeCarrierUsed && continuity.keyframeCarrier !== null) {
    lines.push(
      `validated keyframe ${continuity.keyframeCarrier.storyboardId} is one first_frame carrier; its coverage is not expanded into fabricated reference items`,
    );
  }
  if (decision.reductions.length > 0) {
    lines.push(
      `optional material reduced with a stated reason: ${decision.reductions
        .map(
          (reduction) =>
            `${reduction.materialId ?? reduction.field ?? "unnamed"} (${reduction.reason})`,
        )
        .join(", ")}`,
    );
  }
  return lines;
}

/**
 * Legacy 载体路径（没有传计划）。行为与历史编译逐字节一致：按 manifest 里的媒体推断模式，
 * 必需素材先占容量，可选素材削减时写明原因，必需素材无法表达时直接失败。
 *
 * 只有不传 `carrierPlan`/`carrierPlanner` 的旧调用方会走到这里；结果里标记为 `compiler_legacy`。
 */
function legacyCarrierDecision(
  input: ProductionPromptCompilerInput,
  profile: CapabilityProfile,
  ordered: readonly MaterialWithIndex[],
): ProductionResult<CarrierDecision> {
  const materials = ordered.map(({ material }) => material);
  const mode = input.mode ?? modeFromMaterials(materials);
  if (!profile.modes.includes(mode)) {
    return productionError(
      "invalid_input",
      `profile ${profile.profileId} does not support mode ${mode}`,
      {
        details: { mode, profileId: profile.profileId },
      },
    );
  }
  const materialModeResult = checkModeMaterialCompatibility(mode, materials);
  if (!materialModeResult.ok) {
    return materialModeResult;
  }

  const reductions: OptionalReduction[] = [];
  const counts = { image: 0, video: 0, audio: 0 };
  const selected: MaterialRef[] = [];
  const missingRequired: string[] = [];
  // 必需素材先占容量，即使可选素材在 manifest 顺序里更靠前。选完之后按 manifest 顺序排回去，
  // 让 provider 侧的编号稳定且有意义。
  // text 且语义角色为 sfx 的素材不参与选材：既不占参考容量，也不会进 references。
  const candidates = materials.filter(
    (material) => !(material.modality === "text" && material.semanticRole === "sfx"),
  );
  for (const material of [
    ...candidates.filter((item) => item.required),
    ...candidates.filter((item) => !item.required),
  ]) {
    if (material.required && !material.contentHash) {
      missingRequired.push(material.materialId);
      continue;
    }
    if (!material.required && material.modality !== "text" && !material.contentHash) {
      reductions.push({
        materialId: material.materialId,
        reason: "optional reference has no content hash",
        source: "compiler",
      });
      continue;
    }
    if (material.modality !== "text") {
      const cap = maxForMaterial(profile, material);
      const current = counts[material.modality];
      if (
        current >= cap ||
        counts.image + counts.video + counts.audio >= profile.constraints.maxTotalReferences
      ) {
        if (material.required) missingRequired.push(material.materialId);
        else
          reductions.push({
            materialId: material.materialId,
            reason: `optional ${material.modality} reference exceeds profile capacity`,
            source: "compiler",
          });
        continue;
      }
      counts[material.modality] += 1;
    }
    selected.push(material);
  }
  selected.sort((a, b) => a.order - b.order || a.materialId.localeCompare(b.materialId));
  if (missingRequired.length > 0) {
    return productionError(
      "reference_unavailable",
      "required material cannot be represented without loss",
      {
        details: { materialIds: missingRequired, reductions },
      },
    );
  }
  const selectedModeResult = checkModeMaterialCompatibility(mode, selected);
  if (!selectedModeResult.ok) {
    return selectedModeResult;
  }
  return productionOk({
    mode,
    selected,
    reductions,
    continuity: {
      source: "compiler_legacy",
      mode,
      keyframeCarrierUsed: false,
      coverage: coverageFromMaterials(selected),
      requiredSubjects: requiredSubjectsOf(materials),
      dischargedByKeyframe: [],
      keyframeCarrier: null,
    },
    keyframeReference: null,
    planConstraints: [],
  });
}

/**
 * 有计划的载体路径（D-009）。计划按 fail-closed 校验——声明的模式、已知的素材 id、必需闭包全部有载体、
 * 素材体可冻结——然后严格照它编译。计划没带上的必需素材算失败，绝不静默丢掉。
 */
function plannedCarrierDecision(
  input: ProductionPromptCompilerInput,
  manifest: MaterialManifest,
  profile: CapabilityProfile,
  ordered: readonly MaterialWithIndex[],
): ProductionResult<CarrierDecision> {
  let plan: ContinuityCarrierPlan;
  if (input.carrierPlan !== undefined) {
    plan = input.carrierPlan;
  } else {
    const planned = planContinuityCarriers({
      manifest,
      profile,
      ...(input.carrierPlanner?.keyframe !== undefined
        ? { keyframe: input.carrierPlanner.keyframe }
        : {}),
    });
    if (!planned.ok) {
      return productionError(planned.productionCode, planned.message, {
        recoverable: planned.recoverable,
        details: { ...planned.details, carrierPlanCode: planned.code },
      });
    }
    plan = planned.value;
  }

  if (input.mode !== undefined && input.mode !== plan.mode) {
    return productionError("invalid_input", "declared mode contradicts the carrier plan decision", {
      recoverable: false,
      details: { declaredMode: input.mode, planMode: plan.mode, profileId: profile.profileId },
    });
  }
  if (!profile.modes.includes(plan.mode)) {
    return productionError(
      "invalid_input",
      `carrier plan mode ${plan.mode} is not declared by profile ${profile.profileId}`,
      { recoverable: false, details: { mode: plan.mode, declaredModes: [...profile.modes] } },
    );
  }
  if (plan.keyframeCarrierUsed !== (plan.keyframeCarrier !== null)) {
    return productionError("invalid_input", "carrier plan keyframe fields contradict each other", {
      recoverable: false,
      details: {
        keyframeCarrierUsed: plan.keyframeCarrierUsed,
        keyframeCarrier: plan.keyframeCarrier?.storyboardId ?? null,
      },
    });
  }

  const duplicateIds = plan.selectedMaterialIds.filter(
    (materialId, index) => plan.selectedMaterialIds.indexOf(materialId) !== index,
  );
  if (duplicateIds.length > 0) {
    return productionError("invalid_input", "carrier plan selects the same material twice", {
      recoverable: false,
      details: { materialIds: [...new Set(duplicateIds)] },
    });
  }
  const byId = new Map(ordered.map(({ material }) => [material.materialId, material] as const));
  const unknownIds = plan.selectedMaterialIds.filter((materialId) => !byId.has(materialId));
  if (unknownIds.length > 0) {
    return productionError(
      "invalid_input",
      "carrier plan selected materials that the manifest does not declare",
      {
        recoverable: false,
        details: { materialIds: unknownIds, manifestId: manifest.manifestId },
      },
    );
  }
  const selected = plan.selectedMaterialIds
    .map((materialId) => byId.get(materialId))
    .filter((material): material is MaterialRef => material !== undefined);
  selected.sort((a, b) => a.order - b.order || a.materialId.localeCompare(b.materialId));
  const selectedIds = new Set(selected.map((material) => material.materialId));

  // 选中的素材体必须先可识别，才能冻结进快照（D-011）。
  const hashless = selected
    .filter((material) => material.modality !== "text" && material.contentHash === undefined)
    .map((material) => material.materialId);
  if (hashless.length > 0) {
    return productionError(
      "reference_unavailable",
      "carrier plan selects material without a content hash that cannot be frozen into a snapshot",
      { recoverable: false, details: { materialIds: hashless, mode: plan.mode } },
    );
  }

  // 必需闭包：每个必需媒体素材要么被发出、要么由关键帧代偿、要么能证明被关键帧的 subject 覆盖。
  const keyframeCarrier = plan.keyframeCarrier;
  const discharged = new Set(plan.dischargedByKeyframe);
  const uncovered: string[] = [];
  for (const { material } of ordered) {
    if (!material.required || material.modality === "text") continue;
    if (selectedIds.has(material.materialId) || discharged.has(material.materialId)) continue;
    const coveredByKeyframe =
      keyframeCarrier !== null &&
      material.subjectIds.length > 0 &&
      material.subjectIds.every((subjectId) => keyframeCarrier.subjectIds.includes(subjectId));
    if (!coveredByKeyframe) uncovered.push(material.materialId);
  }
  if (uncovered.length > 0) {
    return productionError(
      "reference_unavailable",
      "carrier plan leaves required material without a carrier",
      {
        recoverable: false,
        details: {
          materialIds: uncovered,
          mode: plan.mode,
          keyframeCarrierUsed: plan.keyframeCarrierUsed,
          carrierPlanVerdict: "required_material_not_carried",
        },
      },
    );
  }

  let keyframeReference: SnapshotReference | null = null;
  if (plan.keyframeCarrierUsed && keyframeCarrier !== null) {
    if (keyframeCarrier.contentHash === undefined) {
      return productionError(
        "reference_unavailable",
        "the validated keyframe carrier has no content hash and cannot be frozen into a snapshot",
        { recoverable: false, details: { storyboardId: keyframeCarrier.storyboardId } },
      );
    }
    // 一个发出的载体只对应一个快照条目：manifest 素材绑定了同一素材体时，素材自己的 reference
    // 就是那个条目；否则由分镜关键帧占 first_frame 位。
    const bound =
      keyframeCarrier.materialId !== undefined && selectedIds.has(keyframeCarrier.materialId);
    if (!bound) {
      keyframeReference = {
        materialId: keyframeCarrier.materialId ?? keyframeCarrier.storyboardId,
        contentHash: keyframeCarrier.contentHash,
        semanticRole: keyframeCarrier.role,
        providerRole: keyframeCarrier.role,
        subjectIds: [...keyframeCarrier.subjectIds].sort(),
        order: keyframeReferenceOrder(manifest, selected),
      };
    }
  }

  const sentShape: MaterialRef[] = [...selected];
  if (keyframeReference !== null) {
    sentShape.push({
      materialId: keyframeReference.materialId,
      contentHash: keyframeReference.contentHash,
      modality: "image",
      semanticRole: "first_frame",
      subjectIds: [...(keyframeCarrier?.subjectIds ?? [])],
      required: true,
      order: keyframeReference.order,
    });
  }
  const shapeResult = checkModeMaterialCompatibility(plan.mode, sentShape);
  if (!shapeResult.ok) {
    return shapeResult;
  }

  return productionOk({
    mode: plan.mode,
    selected,
    reductions: plan.optionalReductions.map((reduction) => ({
      materialId: reduction.materialId,
      reason: reduction.reason,
      message: reduction.message,
      source: "carrier_plan",
    })),
    continuity: {
      source: "carrier_plan",
      mode: plan.mode,
      keyframeCarrierUsed: plan.keyframeCarrierUsed,
      // 浅拷贝：编译结果不引用调用方的计划对象，避免调用方后续改动影响已编译结果。
      coverage: { ...plan.coverage },
      requiredSubjects: requiredSubjectsOf(ordered.map(({ material }) => material)),
      dischargedByKeyframe: [...plan.dischargedByKeyframe],
      keyframeCarrier: keyframeCarrier === null ? null : { ...keyframeCarrier },
    },
    keyframeReference,
    planConstraints: [...plan.preservedConstraints],
  });
}

/**
 * 选载体决策路径：同时传 `carrierPlan` 与 `carrierPlanner` 属于调用错误，直接拒绝；
 * 传了任一个走计划路径，都没传才回退 legacy 路径。
 */
function resolveCarrierDecision(
  input: ProductionPromptCompilerInput,
  manifest: MaterialManifest,
  profile: CapabilityProfile,
  ordered: readonly MaterialWithIndex[],
): ProductionResult<CarrierDecision> {
  if (input.carrierPlan !== undefined && input.carrierPlanner !== undefined) {
    return productionError(
      "invalid_input",
      "pass either a decided carrierPlan or carrierPlanner inputs, never both",
      { recoverable: false, details: { planMode: input.carrierPlan.mode } },
    );
  }
  if (input.carrierPlan !== undefined || input.carrierPlanner !== undefined) {
    return plannedCarrierDecision(input, manifest, profile, ordered);
  }
  return legacyCarrierDecision(input, profile, ordered);
}

/**
 * 把选中素材里的台词行编成提示词片段：每条台词写成说话人标签加 `<d>[materialId]</d>` 引用，保持原始语言。
 *
 * 说话人编号按台词素材在 `selected` 里的序位（S1、S2……），没有 subjectIds 的记为 Narrator；
 * 调用方必须传与 `buildSubjectIdentifiers` 同一份有序列表，两处编号才对得上。没有台词返回空串。
 */
function extractDialogueLines(selected: readonly MaterialRef[]): string {
  const dialogueMaterials = selected.filter(
    (m) => m.modality === "text" && (m.semanticRole === "voice" || m.semanticRole === "narration"),
  );
  if (dialogueMaterials.length === 0) return "";

  return dialogueMaterials
    .map((m, index) => {
      const speakerLabel = m.subjectIds.length > 0 ? `S${index + 1}` : "Narrator";
      return `<${speakerLabel}> <d>[${m.materialId}]</d>`;
    })
    .join("\n");
}

/**
 * 给素材里出现的 subject 编稳定的 S# 标识：按素材顺序、首次出现的先后编号，同一 subject 只编一次。
 *
 * 生成的 `S1 (subjectId): identity preserved from reference materials.` 行会进提示词，
 * 与 `extractDialogueLines` 的说话人编号共用同一套顺序，不要在中间重排素材。没有 subject 时返回空串。
 */
function buildSubjectIdentifiers(selected: readonly MaterialRef[]): string {
  const subjectIds = new Map<string, string>();
  let counter = 0;
  for (const m of selected) {
    for (const sid of m.subjectIds) {
      if (!subjectIds.has(sid)) {
        counter++;
        subjectIds.set(sid, `S${counter}`);
      }
    }
  }
  if (subjectIds.size === 0) return "";
  const lines: string[] = [];
  for (const [id, label] of subjectIds) {
    lines.push(`${label} (${id}): identity preserved from reference materials.`);
  }
  return lines.join("\n");
}

/**
 * H3 Base 三段式提示词体（integrated_multimodal_description / overall_soundscape /
 * non_diegetic_music），用于非参考模式。
 *
 * 第一段按固定顺序拼：镜头目标、上下文、素材绑定、subject 标识、台词。overall_soundscape 与
 * non_diegetic_music 没有输入来源，固定写 N/A。
 * 选 Base 还是 Reference 由 `profile.promptStage` 与 mode 决定，本函数不判断。段落名被
 * `packages/providers/src/__tests__/productionPromptCompiler.test.ts` 断言，改动即破坏契约测试。
 */
function h3BaseSections(planSlice: PlanSlice, selected: readonly MaterialRef[]): string {
  const bindings = selected
    .filter((material) => material.modality !== "text")
    .map((material) => `${material.materialId} (${material.semanticRole}; ${material.modality})`)
    .join(", ");
  const dialogue = extractDialogueLines(selected);
  const subjects = buildSubjectIdentifiers(selected);
  const details = [
    `[Shot] ${planSlice.goal}${planSlice.contextNotes ? `\nContext: ${planSlice.contextNotes}` : ""}`,
    bindings ? `\nReference bindings: ${bindings}` : "",
    subjects ? `\nSubject identifiers:\n${subjects}` : "",
    dialogue ? `\nDialogue (preserve verbatim, original language):\n${dialogue}` : "",
  ]
    .filter(Boolean)
    .join("");
  return [
    `integrated_multimodal_description:\n${details}`,
    "overall_soundscape:\nN/A",
    "non_diegetic_music:\nN/A",
  ].join("\n\n");
}

/**
 * H3 Reference 六段式提示词体，用于 `reference`/`ref2va` 模式：比 Base 多出 subject_definitions、
 * summary、retention_analysis 三段，把每个参考图当 `<Subject N>` 描述并要求 fully_preserved。
 *
 * 没有参考图时相关段落写 N/A，summary 的宾语退化成 `the scene`——这些是提示词模板的一部分，
 * 会被 `packages/providers/src/__tests__/productionPromptCompiler.test.ts` 断言，不要随手改文案。
 * 音频段列出音频参考，没有就写 N/A。
 */
function h3ReferenceSections(planSlice: PlanSlice, selected: readonly MaterialRef[]): string {
  const subjects = selected.filter((material) => IMAGE_ROLES.has(material.semanticRole));
  const subjectLines = subjects.length
    ? subjects.map((material, index) => {
        const subjectId = material.subjectIds[0] ?? material.materialId;
        return `<Subject ${index + 1}> is ${subjectId}, preserved from reference ${material.materialId}.`;
      })
    : "N/A - no reference images were supplied for this shot.";
  const subjectRefs = subjects.length
    ? subjects
        .map((material, index) => `<Subject ${index + 1}> (${material.materialId})`)
        .join(", ")
    : "the scene";
  const retention = subjects.length
    ? subjects
        .map(
          (material, index) =>
            `<Subject ${index + 1}> (material ${material.materialId}): fully_preserved - keep its appearance and bound subjects unchanged.`,
        )
        .join("\n")
    : "N/A - no reference images were supplied for this shot.";
  const audio = selected
    .filter((material) => material.modality === "audio")
    .map((material) => `audio reference ${material.materialId} follows the planned timing`)
    .join(", ");
  const dialogue = extractDialogueLines(selected);
  const subjectIds = buildSubjectIdentifiers(selected);
  const detailedDescription = [
    `[Shot] ${planSlice.goal}${planSlice.contextNotes ? `\nContext: ${planSlice.contextNotes}` : ""}`,
    subjectIds ? `\nSubject identifiers (S# stable across the plan):\n${subjectIds}` : "",
    dialogue
      ? `\nDialogue (preserve verbatim in original language, do not translate):\n${dialogue}`
      : "",
  ]
    .filter(Boolean)
    .join("");
  return [
    `subject_definitions:\n${subjectLines}`,
    `summary:\n[reference generation] The target video features ${subjectRefs}.`,
    `retention_analysis:\n${retention}`,
    `detailed_description:\n${detailedDescription}`,
    `overall_soundscape:\n${audio || "N/A"}`,
    "non_diegetic_music:\nN/A",
  ].join("\n\n");
}

/**
 * 非 H3 阶段的单段创意指令：镜头目标、上下文，加上按顺序编号的素材绑定清单
 * （`Picture 1: <materialId> (语义角色;模态;vendor 角色) subjects=…`）。
 *
 * 编号按 `selected` 的完整顺序（含文字素材的 Text N），所以图片的 `Picture N` 与快照 `references`
 * 的次序不是一一对应：中间夹了文字素材时编号会跳。
 */
function creativeInstruction(
  planSlice: PlanSlice,
  selected: readonly MaterialRef[],
  referenceBindings: "listed" | "omit",
): string {
  const bindings = selected.map((material, index) => {
    const subjects =
      material.subjectIds.length > 0 ? ` subjects=${material.subjectIds.join(",")}` : "";
    const label =
      material.modality === "image"
        ? "Picture"
        : material.modality === "video"
          ? "Video"
          : material.modality === "audio"
            ? "Audio"
            : "Text";
    return `${label} ${index + 1}: ${material.materialId} (${material.semanticRole};${material.modality};${providerRole(material)})${subjects}`;
  });
  return [
    planSlice.goal,
    planSlice.contextNotes ? `Context: ${planSlice.contextNotes}` : "",
    bindings.length && referenceBindings === "listed"
      ? `Reference bindings:\n${bindings.join("\n")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * 拼 provider 的 `content[]`：提示词在最前，随后是媒体项；关键帧载体若有，排在媒体项之前占首帧位。
 *
 * 只有非文字素材进 `content`：台词、叙事这类文字素材不在这里，提示词里只留它们的 materialId
 * （`<d>[…]</d>`），需要文本体的 provider 由 body 的 `materialIds` 定位。项序即 provider 侧编号。
 */
function bodyContent(
  prompt: string,
  selected: readonly MaterialRef[],
  keyframeReference: SnapshotReference | null,
): Record<string, unknown>[] {
  return [
    { type: "text", text: prompt },
    // 已校验的关键帧载体是确实要发的输入：它排在媒体项最前，占 first_frame 位，与各参考并列。
    ...(keyframeReference !== null
      ? [
          {
            type: "image_url",
            material_id: keyframeReference.materialId,
            role: keyframeReference.providerRole ?? keyframeReference.semanticRole,
          },
        ]
      : []),
    ...selected
      .filter((material) => material.modality !== "text")
      .map((material) => ({
        type:
          material.modality === "image"
            ? "image_url"
            : material.modality === "video"
              ? "video_url"
              : "audio_url",
        material_id: material.materialId,
        role: providerRole(material),
      })),
  ];
}

/**
 * 按 `profile.service` 拼各家的请求体。四家的字段差异是刻意的，不要为了「统一」互相借字段：
 *
 * - `minimax_h3_v2`：需要发声时才带 `generate_audio`（官方 V2 契约里原生音频常开，没有独立音频开关）；
 * - `volcengine_ark`：多一个 `omni_reference_task_type`（仅 reference/edit/extend 时带），固定 `output_format: "mp4"`；
 * - `comfyui_local`：不发提示词分段，改发 `workflow` 与 `materialIds`；音频开关叫 `nativeAudio`，
 *   时长同时给毫秒 `targetDurationMs` 与 provider 秒数；
 * - 其余（OpenAI 兼容一类）：`materialIds` 只在非空时带，负向提示在这一个分支映射为 `negative_prompt`。
 *
 * 前三个分支不在这里发负向提示：调用方用编译结果的 `negative` 字段在 transport 层发送
 * （见 `vendorVideo.ts` 的映射与 `__tests__/negativePromptCapability.test.ts`）。
 * `duration` 一律是 provider 口径的秒；edit/extend 由上游置 -1（自动），不要当 0 处理。
 */
function providerBody(
  profile: CapabilityProfile,
  mode: GenerationMode,
  prompt: string,
  selected: readonly MaterialRef[],
  keyframeReference: SnapshotReference | null,
  options: ProductionPromptCompilerOptions,
  targetDurationMs: number,
  providerDurationSec: number,
  resolution: string | null,
  aspectRatio: string | null,
  generateAudio: boolean,
): Record<string, unknown> {
  const content = bodyContent(prompt, selected, keyframeReference);
  const sentIds = selected.map((material) => material.materialId);
  if (keyframeReference !== null) sentIds.push(keyframeReference.materialId);
  if (profile.service === "minimax_h3_v2") {
    return {
      model: profile.modelId,
      content,
      duration: providerDurationSec,
      resolution,
      ratio: aspectRatio,
      ...(generateAudio ? { generate_audio: true } : {}),
    };
  }
  if (profile.service === "volcengine_ark") {
    return {
      model: profile.modelId,
      content,
      ...(mode === "reference" || mode === "edit" || mode === "extend"
        ? { omni_reference_task_type: mode }
        : {}),
      duration: providerDurationSec,
      resolution,
      ratio: aspectRatio,
      ...(generateAudio ? { generate_audio: true } : {}),
      output_format: "mp4",
    };
  }
  if (profile.service === "comfyui_local") {
    return {
      workflow: profile.workflow,
      model: profile.modelId,
      prompt,
      materialIds: sentIds,
      targetDurationMs,
      duration: providerDurationSec,
      resolution,
      ratio: aspectRatio,
      ...(generateAudio ? { nativeAudio: true } : {}),
    };
  }
  return {
    model: profile.modelId,
    prompt,
    ...(sentIds.length ? { materialIds: sentIds } : {}),
    duration: providerDurationSec,
    resolution,
    ratio: aspectRatio,
    ...(generateAudio ? { generate_audio: true } : {}),
    ...(options.negative ? { negative_prompt: options.negative } : {}),
  };
}

/**
 * 编译主流程：校验三份输入 → 定载体决策 → 校验时长、分辨率、画幅落在 profile 范围内 → 生成提示词 →
 * 冻结快照 → 拼 provider body。
 *
 * 顺序约束：时长校验在生成提示词与快照之前（快照里含 `targetDurationMs` 与换算出的秒数）；
 * `canonicalHash` 必须在返回前算好，调用方靠它判重。
 * 失败一律走 `ProductionResult` 的 error 分支并带错误 code，不抛异常。
 */
function compileInput(input: ProductionPromptCompilerInput): ProductionResult<CompiledRequest> {
  const sliceParsed = PlanSliceSchema.safeParse(input.planSlice);
  const profileParsed = CapabilityProfileSchema.safeParse(input.profile);
  const manifestResult = validateMaterialManifest(input.manifest);
  if (!sliceParsed.success || !profileParsed.success || !manifestResult.ok) {
    return productionError("invalid_input", "production compile input failed contract validation", {
      details: {
        planSlice: sliceParsed.success
          ? undefined
          : sliceParsed.error.issues.slice(0, 10).map((i) => i.message),
        profile: profileParsed.success
          ? undefined
          : profileParsed.error.issues.slice(0, 10).map((i) => i.message),
        manifest: manifestResult.ok ? undefined : manifestResult.message,
      },
    });
  }
  const planSlice = sliceParsed.data;
  const profile = profileParsed.data;
  const manifest = manifestResult.value;
  const ordered = orderedMaterials(manifest);
  const decisionResult = resolveCarrierDecision(input, manifest, profile, ordered);
  if (!decisionResult.ok) {
    return decisionResult;
  }
  const decision = decisionResult.value;
  const { mode, selected } = decision;
  const reductions: OptionalReduction[] = [...decision.reductions];

  const targetDurationMs = input.targetDurationMs ?? profile.constraints.minDurationMs;
  if (
    !Number.isInteger(targetDurationMs) ||
    targetDurationMs < profile.constraints.minDurationMs ||
    targetDurationMs > profile.constraints.maxDurationMs
  ) {
    return productionError("out_of_range", "target duration is outside the selected profile", {
      details: {
        targetDurationMs,
        minDurationMs: profile.constraints.minDurationMs,
        maxDurationMs: profile.constraints.maxDurationMs,
      },
    });
  }
  const providerDurationSec =
    mode === "edit" || mode === "extend" ? -1 : Math.max(1, Math.round(targetDurationMs / 1000));
  const resolution = input.resolution ?? profile.constraints.resolutions[0] ?? null;
  if (resolution && !profile.constraints.resolutions.includes(resolution)) {
    return productionError(
      "out_of_range",
      `resolution ${resolution} is not supported by the profile`,
      {
        details: { resolution, supported: profile.constraints.resolutions },
      },
    );
  }
  const aspectRatio = input.aspectRatio ?? profile.constraints.aspectRatios[0] ?? null;
  if (aspectRatio && !profile.constraints.aspectRatios.includes(aspectRatio)) {
    return productionError(
      "out_of_range",
      `aspect ratio ${aspectRatio} is not supported by the profile`,
      {
        details: { aspectRatio, supported: profile.constraints.aspectRatios },
      },
    );
  }

  const stage: PromptStage = profile.promptStage;
  const modeStr: string = mode;
  const isReferenceMode = modeStr === "reference" || modeStr === "ref2va";
  const prompt =
    stage === "h3_rewrite"
      ? isReferenceMode
        ? h3ReferenceSections(planSlice, selected)
        : h3BaseSections(planSlice, selected)
      : creativeInstruction(planSlice, selected, input.referenceBindings ?? "listed");
  if (input.manualPrompt?.locked && input.manualPrompt.text !== prompt) {
    return productionError(
      "invalid_input",
      "locked manual prompt does not match the compiled request",
      {
        details: { promptLock: "validation_failed" },
      },
    );
  }
  const preservedConstraints = [
    "plan goal is preserved verbatim",
    "material order and subject bindings are preserved",
    "required references are never reduced",
    "dialogue is preserved in original language with <d> tags and stable S# speaker identifiers",
    stage === "h3_rewrite"
      ? `H3 ${isReferenceMode ? "Reference six-section" : "Base three-section"} structure is selected once from profile.promptStage and mode`
      : "provider receives one creative instruction",
    ...carrierConstraints(decision),
    ...decision.planConstraints,
  ];
  if (input.negative && stage === "h3_rewrite") {
    // H3 两个阶段都没有负向提示输入，带了也只能丢掉——记成一条可选削减让调用方看得见，不静默忽略。
    reductions.push({
      field: "negative",
      reason: "selected H3 prompt stage has no negative-prompt input",
      source: "compiler",
    });
  }
  const generateAudio =
    profile.constraints.audio === "always" ||
    (profile.constraints.audio === "optional" && input.generateAudio === true);
  // 快照里的 references 就是本次真正发出的那几条：选中的媒体素材，加上「已校验关键帧占帧位且
  // 没有 manifest 素材绑定同一素材体」时的那一个载体条目。coverage 绝不展开成逐 subject 的参考项。
  const references: SnapshotReference[] = selected
    .filter((material) => material.modality !== "text")
    .map((material) => {
      const subjectIds = new Set(material.subjectIds);
      const keyframe = decision.continuity.keyframeCarrier;
      if (
        keyframe &&
        (keyframe.materialId === material.materialId ||
          keyframe.contentHash === material.contentHash)
      ) {
        for (const subjectId of keyframe.subjectIds) subjectIds.add(subjectId);
      }
      return {
        materialId: material.materialId,
        contentHash: material.contentHash as string,
        semanticRole: material.semanticRole,
        providerRole: providerRole(material),
        subjectIds: [...subjectIds].sort(),
        order: material.order,
      };
    });
  if (decision.keyframeReference !== null) {
    references.push(decision.keyframeReference);
  }
  references.sort((a, b) => a.order - b.order || a.materialId.localeCompare(b.materialId));
  const planRef = input.planRef ?? {
    planId: manifest.planId ?? "plan-unbound",
    revision: manifest.planRevision ?? 0,
  };
  const groupId = input.groupId ?? planSlice.groupIds[0] ?? "group-unbound";
  const snapshotIdentity = defaultStableHash(
    JSON.stringify({
      planRef,
      groupId,
      mode,
      profileId: profile.profileId,
      prompt,
      references,
      targetDurationMs,
      resolution,
      aspectRatio,
    }),
  ).slice(0, 128);
  const snapshotContinuity: SnapshotContinuity = {
    source: decision.continuity.source,
    requiredSubjects: [...decision.continuity.requiredSubjects].sort(),
    coverage: Object.values(decision.continuity.coverage).sort((a, b) =>
      a.subjectId.localeCompare(b.subjectId),
    ),
    dischargedByKeyframe: [...decision.continuity.dischargedByKeyframe].sort(),
    keyframeCarrier: decision.continuity.keyframeCarrier
      ? {
          storyboardId: decision.continuity.keyframeCarrier.storyboardId,
          role: "first_frame",
          contentHash: decision.continuity.keyframeCarrier.contentHash as string,
          subjectIds: [...decision.continuity.keyframeCarrier.subjectIds].sort(),
          ...(decision.continuity.keyframeCarrier.materialId
            ? { materialId: decision.continuity.keyframeCarrier.materialId }
            : {}),
        }
      : null,
    optionalReductions: reductions.map((reduction) => ({
      ...(reduction.materialId ? { materialId: reduction.materialId } : {}),
      ...(reduction.field ? { field: reduction.field } : {}),
      reason: reduction.reason,
      ...(reduction.source ? { source: reduction.source } : {}),
    })),
  };
  const snapshotBase: GenerationSnapshot = {
    snapshotId: snapshotIdentity,
    mode,
    planRef,
    groupId,
    profileRef: { profileId: profile.profileId, profileVersion: profile.profileVersion },
    adapter: "productionPromptCompiler@1.0.0",
    ...(input.skillRef ? { skillRef: input.skillRef } : {}),
    ...(profile.workflow?.workflowHash ? { workflowHash: profile.workflow.workflowHash } : {}),
    prompt: {
      stage,
      final: prompt,
      ...(input.negative && stage !== "h3_rewrite" ? { negative: input.negative } : {}),
    },
    parameters: {
      targetDurationMs,
      providerDurationSec,
      resolution,
      aspectRatio,
      seed: input.seed ?? null,
      generateAudio,
      frameCount: null,
    },
    references,
    continuity: snapshotContinuity,
    canonicalHash: "pending",
  };
  snapshotBase.canonicalHash = computeSnapshotCanonicalHash(snapshotBase);
  const body = providerBody(
    profile,
    mode,
    prompt,
    selected,
    decision.keyframeReference,
    input,
    targetDurationMs,
    providerDurationSec,
    resolution,
    aspectRatio,
    generateAudio,
  );
  return productionOk({
    body,
    prompt,
    ...(input.negative && stage !== "h3_rewrite" ? { negative: input.negative } : {}),
    mode,
    references,
    continuity: decision.continuity,
    preservedConstraints,
    optionalReductions: reductions,
    snapshot: snapshotBase,
  });
}

/**
 * 编译一次生成请求。两种调用形式：整体传 `ProductionPromptCompilerInput`，或按位置传
 * planSlice、manifest、profile 加可选 options。返回值与失败语义同 `compileInput`。
 */
export function compileGenerationRequest(
  input: ProductionPromptCompilerInput,
): ProductionResult<CompiledRequest>;
export function compileGenerationRequest(
  planSlice: PlanSlice,
  manifest: MaterialManifest,
  profile: CapabilityProfile,
  options?: ProductionPromptCompilerOptions,
): ProductionResult<CompiledRequest>;
export function compileGenerationRequest(
  inputOrSlice: ProductionPromptCompilerInput | PlanSlice,
  manifest?: MaterialManifest,
  profile?: CapabilityProfile,
  options: ProductionPromptCompilerOptions = {},
): ProductionResult<CompiledRequest> {
  const input: ProductionPromptCompilerInput =
    "planSlice" in inputOrSlice
      ? (inputOrSlice as ProductionPromptCompilerInput)
      : {
          ...options,
          planSlice: inputOrSlice,
          manifest: manifest as MaterialManifest,
          profile: profile as CapabilityProfile,
        };
  return compileInput(input);
}

/**
 * 端口形状的入口，供 E 的 `compileRequest` 消费方使用：`planRef`/`groupId` 具名传入，其余选项收在 `options`。
 *
 * 必须带已加载的 `slice`；缺失时直接以 `invalid_input` 失败，提示先按 planRef 载入切片——本函数不查库。
 * `carrierPlan`/`carrierPlanner` 优先于 `options` 里的同名字段。
 */
export function compileProductionRequest(input: {
  planRef: { planId: string; revision: number };
  groupId: string;
  manifest: MaterialManifest;
  profile: CapabilityProfile;
  slice?: PlanSlice;
  /** 已决策的 D-009 载体计划；优先于 `options` 里的同名字段。 */
  carrierPlan?: ContinuityCarrierPlan;
  /** 规划器输入，由编译器自己运行规划器；优先于 `options` 里的同名字段。 */
  carrierPlanner?: ContinuityCarrierPlannerOptions;
  options?: Omit<ProductionPromptCompilerOptions, "planRef" | "groupId">;
}): ProductionResult<CompiledRequest> {
  if (!input.slice) {
    return productionError(
      "invalid_input",
      "compileProductionRequest requires a bound PlanSlice; load the slice from planRef before compiling",
      {
        details: {
          planId: input.planRef.planId,
          revision: input.planRef.revision,
          groupId: input.groupId,
        },
      },
    );
  }
  return compileGenerationRequest({
    planSlice: input.slice,
    manifest: input.manifest,
    profile: input.profile,
    planRef: input.planRef,
    groupId: input.groupId,
    ...input.options,
    ...(input.carrierPlan !== undefined ? { carrierPlan: input.carrierPlan } : {}),
    ...(input.carrierPlanner !== undefined ? { carrierPlanner: input.carrierPlanner } : {}),
  });
}
