/**
 * 定义生成素材、模型能力、冻结请求和结果的共享契约。
 *
 * MP — F（准备素材）、B（编译与运输）与 E（冻结、执行、回收）共享的素材和模型边界；
 * 见 `docs/backlogs/2026-09-06-unified-creation/contracts.md` §MP。
 * 素材只记录内部语义角色，映射到供应商请求角色由 B 在编译边界完成；UI 与 skill 不得自造 provider role。
 * 主体与素材是多对多关系：一个主体可出现在多份素材中，一份素材也可包含多个主体。
 */
import { z } from "zod";
import {
  GenerationModeSchema,
  type ProductionErrorCode,
  type ProductionResult,
  RationalFpsSchema,
  productionError,
  productionOk,
} from "./creativePlan.js";
import { PlanIdSchema } from "./creativePlan.js";

// ── 素材引用与清单 ─────────────────────────────────────────────────────────

/** 素材正文的媒体类别，文本也作为可独立携带的素材。 */
export const MaterialModalitySchema = z.enum(["image", "video", "audio", "text"]);
/** 素材清单条目与 `MATERIAL_ROLE_MODALITIES` 共用的类别取值。 */
export type MaterialModality = z.infer<typeof MaterialModalitySchema>;

/** 输入素材的内部语义用途；供应商请求字段由后续编译层映射。 */
export const MaterialSemanticRoleSchema = z.enum([
  "identity",
  "style",
  "scene",
  "prop",
  "product_reference",
  "gameplay_evidence",
  "first_frame",
  "last_frame",
  "motion_reference",
  "audio_follow",
  "audio_reference",
  "video_reference",
  "voice",
  "narration",
  "sfx",
  // 从视频参考素材中提取出的音轨，仍保留其视频来源身份。
  "video_reference_audio_track",
]);
/** 素材条目与冻结快照引用共用的角色取值；provider 请求字段由编译层映射。 */
export type MaterialSemanticRole = z.infer<typeof MaterialSemanticRoleSchema>;

/** 语义角色允许承载的媒体类别；清单校验以此作为领域级约束。 */
export const MATERIAL_ROLE_MODALITIES: Record<MaterialSemanticRole, MaterialModality[]> = {
  identity: ["image", "video", "text"],
  style: ["image", "video"],
  scene: ["image", "video", "text"],
  prop: ["image", "video", "text"],
  product_reference: ["image", "video"],
  gameplay_evidence: ["image", "video"],
  first_frame: ["image"],
  last_frame: ["image"],
  motion_reference: ["video"],
  audio_follow: ["audio"],
  audio_reference: ["audio"],
  video_reference: ["video"],
  voice: ["audio", "text"],
  narration: ["audio", "text"],
  sfx: ["text"],
  video_reference_audio_track: ["audio"],
};

/** 描述一项输入素材、语义用途及其冻结或预处理关联。 */
export const MaterialRefSchema = z
  .object({
    materialId: PlanIdSchema,
    /** 素材所源自的资产或候选项 id；两者同时存在时分别保留来源。 */
    assetId: PlanIdSchema.optional(),
    candidateId: PlanIdSchema.optional(),
    /** 固定使用的资产或候选项版本，存在时从 1 开始计数。 */
    revision: z.number().int().positive().optional(),
    /** 实际媒体正文的内容哈希；必需素材缺少哈希时清单校验失败。 */
    contentHash: z.string().min(1).max(256).optional(),
    modality: MaterialModalitySchema,
    semanticRole: MaterialSemanticRoleSchema,
    /** 素材中涉及的主体；同一主体可关联多项素材，一项素材也可关联多个主体。 */
    subjectIds: z.array(PlanIdSchema).max(50).default([]),
    /** 必需素材不能被裁掉；B 只可缩减可选素材。 */
    required: z.boolean().default(false),
    /** 从 0 开始的稳定顺序，用于确定提示词编号。 */
    order: z.number().int().nonnegative(),
    /** F 所属预处理步骤的引用，例如裁剪、缩放或提取。 */
    preprocessRef: PlanIdSchema.optional(),
  })
  .strict();
/** 校验后的素材引用；subjectIds 允许多对多关联。 */
export type MaterialRef = z.infer<typeof MaterialRefSchema>;

/** 一个计划修订的素材清单；引用数量上限为 200。 */
export const MaterialManifestSchema = z
  .object({
    manifestId: PlanIdSchema,
    planId: PlanIdSchema.optional(),
    planRevision: z.number().int().nonnegative().optional(),
    materials: z.array(MaterialRefSchema).max(200).default([]),
  })
  .strict();
/** 同一修订下需编译的素材集合。 */
export type MaterialManifest = z.infer<typeof MaterialManifestSchema>;

/**
 * 相同媒体正文出现在多个语义条目时，合并主体责任但保留各条目。
 * 一个正文可承担多个角色；后续载体规划可只传输一次正文，不丢失角色信息。
 *
 * 无 `contentHash` 的素材原样返回；合并后的 `subjectIds` 去重并排序，同一输入重复调用结果一致。
 */
export function mergeMaterialSubjectsByContentHash(
  materials: readonly MaterialRef[],
): MaterialRef[] {
  const subjectsByHash = new Map<string, Set<string>>();
  for (const material of materials) {
    if (!material.contentHash) continue;
    const subjects = subjectsByHash.get(material.contentHash) ?? new Set<string>();
    for (const subjectId of material.subjectIds) subjects.add(subjectId);
    subjectsByHash.set(material.contentHash, subjects);
  }
  return materials.map((material) => {
    if (!material.contentHash) return material;
    return {
      ...material,
      subjectIds: [...(subjectsByHash.get(material.contentHash) ?? [])].sort(),
    };
  });
}

/**
 * 校验清单结构、素材 id 与 `order` 唯一性、角色与媒体类别匹配、必需素材的 `contentHash`。
 * 失败返回 `invalid_input`（结构、重复 id/order、角色与类别不匹配）或 `reference_unavailable`
 * （必需素材缺哈希）；成功时按内容哈希合并各条目的 `subjectIds`。
 */
export function validateMaterialManifest(input: unknown): ProductionResult<MaterialManifest> {
  const parsed = MaterialManifestSchema.safeParse(input);
  if (!parsed.success) {
    return productionError("invalid_input", "material manifest schema validation failed", {
      details: { issues: parsed.error.issues.slice(0, 20).map((i) => i.message) },
    });
  }
  const manifest = parsed.data;
  const materialIds = manifest.materials.map((material) => material.materialId);
  const duplicateIds = materialIds.filter((id, index) => materialIds.indexOf(id) !== index);
  if (duplicateIds.length > 0) {
    return productionError("invalid_input", "duplicate material ids", {
      details: { duplicateMaterialIds: [...new Set(duplicateIds)] },
    });
  }
  const orders = manifest.materials.map((material) => material.order);
  const duplicateOrders = orders.filter((order, index) => orders.indexOf(order) !== index);
  if (duplicateOrders.length > 0) {
    return productionError("invalid_input", "duplicate material order values", {
      details: { duplicateOrders: [...new Set(duplicateOrders)] },
    });
  }
  for (const material of manifest.materials) {
    const allowed = MATERIAL_ROLE_MODALITIES[material.semanticRole];
    if (!allowed.includes(material.modality)) {
      return productionError(
        "invalid_input",
        `semantic role ${material.semanticRole} cannot ride on ${material.modality}`,
        { details: { materialId: material.materialId } },
      );
    }
    if (material.required && !material.contentHash) {
      return productionError("reference_unavailable", "required material has no content hash", {
        details: { materialId: material.materialId },
      });
    }
  }
  return productionOk({
    ...manifest,
    materials: mergeMaterialSubjectsByContentHash(manifest.materials),
  });
}

// ── 能力档案：契约版本与实时健康状态分开 ───────────────────────────────────

/**
 * 部署消费创作指令的方式：`creative_instruction` 把指令直接写进提示词；
 * `h3_rewrite` 改由本地 H3 工作流按分节模板渲染，该阶段没有负向提示词输入。
 */
export const PromptStageSchema = z.enum(["creative_instruction", "h3_rewrite"]);
/** 部署消费创作指令的方式；决定提示词用单段还是 H3 分节结构。 */
export type PromptStage = z.infer<typeof PromptStageSchema>;

/** 模型可接受的媒体参数范围；最短时长不得大于最长时长。 */
export const CapabilityConstraintsSchema = z
  .object({
    /** 该部署允许的最短生成时长，单位 ms。 */
    minDurationMs: z.number().int().positive(),
    /** 该部署允许的最长生成时长，单位 ms。 */
    maxDurationMs: z.number().int().positive(),
    /** 单次请求可带的图片素材数上限。 */
    maxImages: z.number().int().nonnegative(),
    /** 单次请求可带的视频素材数上限。 */
    maxVideos: z.number().int().nonnegative(),
    /** 单次请求可带的音频素材数上限。 */
    maxAudios: z.number().int().nonnegative(),
    /** 单次请求所有媒体参考素材的总数上限。 */
    maxTotalReferences: z.number().int().nonnegative(),
    /** 音频策略：none 为静音，optional 跟随请求，always 强制生成音频。 */
    audio: z.enum(["none", "optional", "always"]),
    /** 该部署接受的分辨率字符串，取值随 provider 变化，例如 `480p`、`768P`、`2K`。 */
    resolutions: z.array(z.string().min(1).max(40)).min(1),
    /** 该部署接受的画面比例字符串，例如 `16:9`、`9:16`。 */
    aspectRatios: z.array(z.string().min(1).max(20)).min(1),
  })
  .strict()
  .refine(({ minDurationMs, maxDurationMs }) => minDurationMs <= maxDurationMs, {
    message: "minDurationMs must not exceed maxDurationMs",
  });
/** 供模式校验和载体规划共同使用的媒体能力边界。 */
export type CapabilityConstraints = z.infer<typeof CapabilityConstraintsSchema>;

/** 将部署身份、静态能力约束和独立探测的健康状态组合为一个版本化档案。 */
export const CapabilityProfileSchema = z
  .object({
    profileId: PlanIdSchema,
    /** 契约发布版本；只有契约变化时递增，健康状态变化不改此版本。 */
    profileVersion: z.number().int().positive(),
    provider: z.string().min(1).max(100),
    /** API 或工作流类别，例如 minimax_h3_v2、volcengine_ark、comfyui_local。 */
    service: z.string().min(1).max(100),
    modelId: z.string().min(1).max(200),
    modes: z.array(GenerationModeSchema).min(1),
    promptStage: PromptStageSchema,
    constraints: CapabilityConstraintsSchema,
    /** 此部署禁止同时使用的模式组合，例如 first_last 与 reference。 */
    exclusiveModePairs: z
      .array(z.tuple([GenerationModeSchema, GenerationModeSchema]))
      .max(32)
      .default([]),
    /** 本地工作流身份；service 为 comfyui_local 时必须提供。 */
    workflow: z
      .object({
        workflowId: z.string().min(1),
        workflowHash: z.string().min(1).max(256),
        nodeMappingVersion: z.string().min(1).max(100),
      })
      .strict()
      .optional(),
    /** 账号是否允许使用此档案；默认为禁用。 */
    accountEnabled: z.boolean().default(false),
    /** 独立探测的实时健康证据，不纳入契约版本指纹。 */
    health: z
      .object({
        status: z.enum(["unknown", "healthy", "degraded", "down"]),
        /** 最近一次健康探测的时间戳，单位 ms；0 表示尚未探测。 */
        checkedAtMs: z.number().int().nonnegative(),
      })
      .strict()
      .default({ status: "unknown", checkedAtMs: 0 }),
  })
  .strict()
  .refine((profile) => profile.service !== "comfyui_local" || profile.workflow !== undefined, {
    message: "comfyui_local profiles must declare a workflow",
  })
  .refine(
    (profile) =>
      profile.exclusiveModePairs.every(
        ([a, b]) => profile.modes.includes(a) && profile.modes.includes(b) && a !== b,
      ),
    { message: "exclusiveModePairs must reference distinct declared modes" },
  );
/** 单个部署可用的模式、媒体参数和工作流身份快照。 */
export type CapabilityProfile = z.infer<typeof CapabilityProfileSchema>;

/** 校验部署档案；失败返回 invalid_input，并最多附带 20 条校验问题。 */
export function validateCapabilityProfile(input: unknown): ProductionResult<CapabilityProfile> {
  const parsed = CapabilityProfileSchema.safeParse(input);
  if (!parsed.success) {
    return productionError("invalid_input", "capability profile schema validation failed", {
      details: { issues: parsed.error.issues.slice(0, 20).map((i) => i.message) },
    });
  }
  return productionOk(parsed.data);
}

// ── 模式与素材合法性：非法组合直接拒绝，不做自动修复 ────────────────────────

/** 帧类语义角色；取值与 `MaterialSemanticRoleSchema` 的帧角色保持同步，模式校验用它按角色统计。 */
const FRAME_ROLES: Set<string> = new Set(["first_frame", "last_frame"] as const);

/**
 * 检查领域级模式与素材兼容性；供应商专属约束由 B 处理。
 * 此处拒绝结构非法的组合，避免它们进入请求编译。
 */
export function checkModeMaterialCompatibility(
  mode: z.infer<typeof GenerationModeSchema>,
  materials: readonly MaterialRef[],
): ProductionResult<true> {
  const firstFrames = materials.filter(
    (m) => m.semanticRole === "first_frame" && m.modality === "image",
  );
  const lastFrames = materials.filter(
    (m) => m.semanticRole === "last_frame" && m.modality === "image",
  );
  const motionRefs = materials.filter(
    (m) => m.semanticRole === "motion_reference" && m.modality === "video",
  );
  const genericMediaRefs = materials.filter(
    (m) => m.modality !== "text" && !FRAME_ROLES.has(m.semanticRole),
  );

  switch (mode) {
    case "text":
      if (materials.some((m) => m.modality !== "text")) {
        return productionError("invalid_input", "text mode must not carry media references", {
          details: { mode },
        });
      }
      break;
    case "fl2va":
      // FL2VA 部署绑定不接受通用参考素材，只允许文本、首帧、尾帧或首尾帧组合。
      if (genericMediaRefs.length > 0) {
        return productionError(
          "invalid_input",
          "fl2va mode must not carry generic reference materials",
          { details: { mode, genericMediaRefs: genericMediaRefs.length } },
        );
      }
      if (firstFrames.length > 1 || lastFrames.length > 1) {
        return productionError(
          "invalid_input",
          "fl2va mode allows at most one first and one last frame",
          { details: { mode, firstFrames: firstFrames.length, lastFrames: lastFrames.length } },
        );
      }
      break;
    case "first":
      if (firstFrames.length !== 1 || lastFrames.length > 0 || genericMediaRefs.length > 0) {
        return productionError("invalid_input", "first mode needs exactly one first frame", {
          details: {
            mode,
            firstFrames: firstFrames.length,
            lastFrames: lastFrames.length,
            genericMediaRefs: genericMediaRefs.length,
          },
        });
      }
      break;
    case "last":
      if (lastFrames.length !== 1 || firstFrames.length > 0 || genericMediaRefs.length > 0) {
        return productionError("invalid_input", "last mode needs exactly one last frame", {
          details: {
            mode,
            firstFrames: firstFrames.length,
            lastFrames: lastFrames.length,
            genericMediaRefs: genericMediaRefs.length,
          },
        });
      }
      break;
    case "first_last":
      if (firstFrames.length !== 1 || lastFrames.length !== 1 || genericMediaRefs.length > 0) {
        return productionError(
          "invalid_input",
          "first_last mode needs exactly one first and one last frame",
          {
            details: {
              mode,
              firstFrames: firstFrames.length,
              lastFrames: lastFrames.length,
              genericMediaRefs: genericMediaRefs.length,
            },
          },
        );
      }
      break;
    case "reference":
    case "ref2va":
      if (firstFrames.length > 0 || lastFrames.length > 0) {
        return productionError("invalid_input", `${mode} mode must not carry frame references`, {
          details: { mode },
        });
      }
      if (!materials.some((m) => m.modality !== "text")) {
        return productionError(
          "invalid_input",
          "reference mode requires at least one media reference",
          {
            details: { mode },
          },
        );
      }
      break;
    case "edit":
    case "extend":
      if (motionRefs.length < 1) {
        return productionError(
          "reference_unavailable",
          `${mode} mode requires a motion reference`,
          {
            details: { mode, motionRefs: motionRefs.length },
          },
        );
      }
      if (firstFrames.length > 1 || lastFrames.length > 1) {
        return productionError("invalid_input", `${mode} mode allows at most one frame reference`, {
          details: { mode },
        });
      }
      break;
  }

  // 上面的计数按 `modality === "image"` 过滤帧素材；这里改按角色统计，拦住角色是帧但媒体类别不是
  // 图片的素材（例如 `first_frame` 挂了视频）——它们在前面几项检查里都会被放过。
  const frameMaterials = materials.filter((m) => FRAME_ROLES.has(m.semanticRole));
  if (mode === "first_last" && frameMaterials.length !== 2) {
    return productionError("invalid_input", "first_last mode carries exactly two frames", {
      details: { mode, frameCount: frameMaterials.length },
    });
  }
  return productionOk(true);
}

// ── 生成快照：所有读取方共同信任的冻结请求身份 ───────────────────────────────

/** 已实际传输素材的身份、语义角色和顺序。 */
export const SnapshotReferenceSchema = z
  .object({
    materialId: PlanIdSchema,
    /** 缩减后实际发送内容的哈希，不是原始素材版本的哈希。 */
    contentHash: z.string().min(1).max(256),
    semanticRole: MaterialSemanticRoleSchema,
    /** B 编译时填写的供应商角色；不由 UI 或 skill 提供。 */
    providerRole: z.string().min(1).max(100).optional(),
    /** 该传输正文在素材清单中负责承载的主体。 */
    subjectIds: z.array(PlanIdSchema).max(50).optional(),
    /** 该引用在发送顺序中的位置，从 0 开始。 */
    order: z.number().int().nonnegative(),
  })
  .strict();
/** 已进入冻结请求的素材引用；内容哈希标识实际发送版本。 */
export type SnapshotReference = z.infer<typeof SnapshotReferenceSchema>;

/** 冻结请求为必需主体保留的承载证据，来源可以是素材或关键帧。 */
export const SnapshotSubjectCoverageSchema = z.discriminatedUnion("kind", [
  z
    .object({
      subjectId: PlanIdSchema,
      kind: z.literal("material"),
      materialId: PlanIdSchema,
    })
    .strict(),
  z
    .object({
      subjectId: PlanIdSchema,
      kind: z.literal("keyframe"),
      keyframeId: PlanIdSchema,
      materialId: PlanIdSchema.optional(),
    })
    .strict(),
]);

/** 与实际传输引用一同冻结的主体承载证据。 */
export const SnapshotContinuitySchema = z
  .object({
    /** `carrier_plan` 表示冻结时有载体规划输入；`compiler_legacy` 表示编译器自选的旧路径。 */
    source: z.enum(["carrier_plan", "compiler_legacy"]),
    /** 此快照要求保留承载证据的主体集合。 */
    requiredSubjects: z.array(PlanIdSchema).max(200),
    /** 每个必需主体对应的实际素材或关键帧承载者。 */
    coverage: z.array(SnapshotSubjectCoverageSchema).max(200),
    /** 由关键帧覆盖、因此无需另附主体素材的 id。 */
    dischargedByKeyframe: z.array(PlanIdSchema).max(200),
    keyframeCarrier: z
      .object({
        storyboardId: PlanIdSchema,
        role: z.literal("first_frame"),
        contentHash: z.string().min(1).max(256),
        subjectIds: z.array(PlanIdSchema).max(50),
        materialId: PlanIdSchema.optional(),
      })
      .strict()
      /** null 表示此快照没有可作为主体承载证据的关键帧。 */
      .nullable(),
    /** 编译阶段对可选素材所做的缩减及其原因。 */
    optionalReductions: z
      .array(
        z
          .object({
            materialId: PlanIdSchema.optional(),
            field: z.string().min(1).max(128).optional(),
            reason: z.string().min(1).max(1000),
            source: z.enum(["carrier_plan", "compiler"]).optional(),
          })
          .strict(),
      )
      .max(200),
  })
  .strict()
  .superRefine((continuity, ctx) => {
    // 每个必需主体只能有一条承载记录，且必须在 requiredSubjects 中。
    const required = new Set(continuity.requiredSubjects);
    if (required.size !== continuity.requiredSubjects.length) {
      ctx.addIssue({ code: "custom", message: "requiredSubjects must be unique" });
    }
    const coverageBySubject = new Map<string, z.infer<typeof SnapshotSubjectCoverageSchema>>();
    for (const item of continuity.coverage) {
      if (!required.has(item.subjectId)) {
        ctx.addIssue({
          code: "custom",
          message: `coverage contains non-required subject ${item.subjectId}`,
        });
      }
      if (coverageBySubject.has(item.subjectId)) {
        ctx.addIssue({ code: "custom", message: `coverage duplicates subject ${item.subjectId}` });
      }
      coverageBySubject.set(item.subjectId, item);
    }
    for (const subjectId of required) {
      if (!coverageBySubject.has(subjectId)) {
        ctx.addIssue({
          code: "custom",
          message: `required subject ${subjectId} has no frozen carrier`,
        });
      }
    }
  });
/** 冻结时记录的主体覆盖证明；覆盖重复、缺失或额外主体都会被拒绝。 */
export type SnapshotContinuity = z.infer<typeof SnapshotContinuitySchema>;

const GenerationSnapshotObjectSchema = z
  .object({
    snapshotId: PlanIdSchema,
    mode: GenerationModeSchema,
    planRef: z.object({ planId: PlanIdSchema, revision: z.number().int().nonnegative() }).strict(),
    groupId: PlanIdSchema,
    profileRef: z
      .object({ profileId: PlanIdSchema, profileVersion: z.number().int().positive() })
      .strict(),
    /** 适配器实现版本，例如 `vendorVideo@2.1.0`。 */
    adapter: z.string().min(1).max(200),
    /** 编写提示词的 skill 版本；未使用 skill 时省略。 */
    skillRef: z.string().min(1).max(200).optional(),
    workflowHash: z.string().min(1).max(256).optional(),
    prompt: z
      .object({
        stage: PromptStageSchema,
        final: z.string().min(1),
        negative: z.string().max(4000).optional(),
      })
      .strict(),
    parameters: z
      .object({
        /** 领域目标时长，单位 ms，必须为正整数。 */
        targetDurationMs: z.number().int().positive(),
        /** 适配器换算后的 provider 时长，单位秒；null 表示未指定，-1 表示 provider 自动决定。 */
        providerDurationSec: z
          .number()
          .int()
          .nullable()
          .refine((value) => value === null || value === -1 || value > 0, {
            message: "providerDurationSec must be null, -1 (auto) or positive",
          }),
        /** 未指定时为 null。 */
        resolution: z.string().min(1).max(40).nullable().default(null),
        /** 未指定时为 null。 */
        aspectRatio: z.string().min(1).max(20).nullable().default(null),
        /** 未指定时为 null；字符串形式保留 provider 接受的种子值。 */
        seed: z.string().min(1).max(100).nullable().default(null),
        /** 请求 provider 生成原生音轨；默认不生成。 */
        generateAudio: z.boolean().default(false),
        /** 请求生成的总帧数；null 表示未通过帧数指定时长。 */
        frameCount: z.number().int().nonnegative().nullable().default(null),
      })
      .strict(),
    /** 按实际发送顺序排列的素材身份；不保存 URL。 */
    references: z.array(SnapshotReferenceSchema).max(200),
    /**
     * 载体规划证明；规则见 `docs/designs/2026-09-21-小说到连续剧视觉一致性闭环.md` D-009。
     * 只有早于该规则的旧快照可以省略。
     */
    continuity: SnapshotContinuitySchema.optional(),
    /** 冻结请求时记录的预算批准关联。 */
    approvalRef: z
      .object({
        budgetEventId: PlanIdSchema.optional(),
        decidedBy: z.string().min(1).max(200).optional(),
      })
      .strict()
      .optional(),
    /** 对规范形式计算的身份哈希；密钥字段与签名 URL 查询串不参与。 */
    canonicalHash: z.string().min(1).max(256),
  })
  .strict();
/** 生成请求的不可变身份；新快照还必须通过素材和主体覆盖交叉校验。 */
export const GenerationSnapshotSchema = GenerationSnapshotObjectSchema.superRefine(
  (snapshot, ctx) => {
    const continuity = snapshot.continuity;
    if (!continuity) return; // 旧快照仍可读取，但缺少 D-009 的载体规划证明。

    for (const [index, reference] of snapshot.references.entries()) {
      if (reference.subjectIds === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["references", index, "subjectIds"],
          message: "new continuity snapshots must freeze subjectIds for every reference",
        });
      }
    }

    const referenceById = new Map(
      snapshot.references.map((reference) => [reference.materialId, reference]),
    );
    for (const [index, coverage] of continuity.coverage.entries()) {
      if (coverage.kind === "material") {
        const reference = referenceById.get(coverage.materialId);
        if (!reference?.subjectIds?.includes(coverage.subjectId)) {
          ctx.addIssue({
            code: "custom",
            path: ["continuity", "coverage", index],
            message: `material coverage for ${coverage.subjectId} is absent from the frozen reference`,
          });
        }
      } else if (!continuity.keyframeCarrier?.subjectIds.includes(coverage.subjectId)) {
        ctx.addIssue({
          code: "custom",
          path: ["continuity", "coverage", index],
          message: `keyframe coverage for ${coverage.subjectId} is absent from the frozen keyframe`,
        });
      }
    }

    const keyframe = continuity.keyframeCarrier;
    if (keyframe) {
      const referenceId = keyframe.materialId ?? keyframe.storyboardId;
      const reference = referenceById.get(referenceId);
      if (
        !reference ||
        reference.contentHash !== keyframe.contentHash ||
        !keyframe.subjectIds.every((subjectId) => reference.subjectIds?.includes(subjectId))
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["continuity", "keyframeCarrier"],
          message: "keyframe carrier is not verifiable against an actual frozen reference",
        });
      }
    }
  },
);
/** 快照身份字段白名单；读取方先丢掉 schema 不认识的键（例如 `projectionDiagnostics`）再解析。 */
export const GENERATION_SNAPSHOT_KEYS = Object.freeze(
  Object.keys(GenerationSnapshotObjectSchema.shape),
);
/** 提交和恢复时使用的已校验请求快照。 */
export type GenerationSnapshot = z.infer<typeof GenerationSnapshotSchema>;

// 从身份指纹中排除可能变化或包含凭证的传输信息。
const SECRET_KEY_PATTERN = /(token|secret|password|api_?key|authorization|signature)/i;
const SIGNED_URL_QUERY_PATTERN = /^(https?:\/\/[^\s?]+)\?.*$/i;

/**
 * 生成快照的规范 JSON：排序对象键、删除敏感键、移除签名 URL 的查询串。
 * 媒体内容哈希、角色、音频和 seed 保留在身份中。
 *
 * 值为 `undefined` 的自有键会渲染成 `null`，而 `JSON.stringify` 会直接丢掉该键：
 * 存正文前必须剔除未定义字段，否则存下来的正文重算不出同一哈希。
 */
export function canonicalSnapshotJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "string") {
      const bare = SIGNED_URL_QUERY_PATTERN.exec(value);
      const bareUrl = bare?.[1];
      return JSON.stringify(bareUrl !== undefined ? bareUrl : value);
    }
    return JSON.stringify(value ?? null);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalSnapshotJson(item)).join(",")}]`;
  }
  const keys = Object.keys(value)
    .filter((key) => !SECRET_KEY_PATTERN.test(key))
    .sort();
  const body = keys
    .map(
      (key) =>
        `${JSON.stringify(key)}:${canonicalSnapshotJson((value as Record<string, unknown>)[key])}`,
    )
    .join(",");
  return `{${body}}`;
}

/**
 * 默认进程内稳定哈希，采用 cyrb53 风格的 64 位混合，不具备密码学强度。
 * 需要 SHA-256 时由调用方传入实现；修改混合常量会改变已有身份哈希。
 */
export function defaultStableHash(input: string): string {
  let h1 = 0xdead_beef;
  let h2 = 0x41c6_ce57;
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `stable_${(h2 >>> 0).toString(16).padStart(8, "0")}${(h1 >>> 0).toString(16).padStart(8, "0")}`;
}

/**
 * 根据快照自身内容重算规范哈希；只有与存储的 `canonicalHash` 一致时快照才可信。
 *
 * 身份只投影已知 schema 字段，未知键和敏感键不参与计算。引用按 materialId 排序，避免数组顺序变化改写身份；
 * 内容哈希、角色、音频和 seed 保留在投影中。`continuity` 与 `canonicalHash` 自身不在投影里，
 * 因此补写载体规划证明不会改写已有快照的身份哈希。
 */
export function computeSnapshotCanonicalHash(
  snapshot: GenerationSnapshot,
  hash: (input: string) => string = defaultStableHash,
): string {
  const references = [...snapshot.references].sort((a, b) =>
    a.materialId === b.materialId ? a.order - b.order : a.materialId < b.materialId ? -1 : 1,
  );
  const projection = {
    snapshotId: snapshot.snapshotId,
    mode: snapshot.mode,
    planRef: snapshot.planRef,
    groupId: snapshot.groupId,
    profileRef: snapshot.profileRef,
    adapter: snapshot.adapter,
    skillRef: snapshot.skillRef ?? null,
    workflowHash: snapshot.workflowHash ?? null,
    prompt: snapshot.prompt,
    parameters: snapshot.parameters,
    references,
    approvalRef: snapshot.approvalRef ?? null,
  };
  return hash(canonicalSnapshotJson(projection));
}

// ── 生成结果：明确区分提交、轮询与下载分支 ───────────────────────────────────

/** 从生成媒体探测到的音轨元数据。 */
export const AudioTrackInfoSchema = z
  .object({
    /** 音轨时长，单位 ms。 */
    durationMs: z.number().int().nonnegative(),
    /** 采样率，单位 Hz；null 表示尚未探测或媒体未提供此值。 */
    sampleRate: z.number().int().positive().nullable().default(null),
    /** 声道数；null 表示尚未探测或媒体未提供此值。 */
    channels: z.number().int().positive().nullable().default(null),
  })
  .strict();
/** 音轨时长、采样率与声道信息。 */
export type AudioTrackInfo = z.infer<typeof AudioTrackInfoSchema>;

/** 已生成候选媒体的持久位置、内容身份与已探测属性。 */
export const GeneratedMediaSchema = z
  .object({
    candidateId: PlanIdSchema,
    mediaType: z.enum(["video", "image", "audio"]),
    contentHash: z.string().min(1).max(256),
    /** 候选媒体的落点：`local_path` 是宿主文件系统路径，`remote_url` 是远端地址（交付路径尚未实现远端下载）。 */
    location: z
      .object({
        kind: z.enum(["local_path", "remote_url"]),
        value: z.string().min(1).max(2000),
      })
      .strict(),
    /** 媒体时长，单位 ms；null 表示静态媒体或尚未探测。 */
    durationMs: z.number().int().positive().nullable().default(null),
    /** 媒体宽度，单位 px；null 表示未探测或媒体类型不适用。 */
    widthPx: z.number().int().positive().nullable().default(null),
    /** 媒体高度，单位 px；null 表示未探测或媒体类型不适用。 */
    heightPx: z.number().int().positive().nullable().default(null),
    /** 媒体帧率；null 表示未探测或媒体类型不适用。 */
    fps: RationalFpsSchema.nullable().default(null),
    /** 实际媒体已确认包含音轨；不表示该音轨由原生音视频模型生成。 */
    hasAudio: z.boolean().default(false),
    /** 媒体正文内含原生音轨；为 true 时无需另存音频文件或回退到 TTS。 */
    nativeAudio: z.boolean().default(false),
    /** 原生音轨或 ffprobe 确认有音频时填写；null 表示尚未探测音轨信息。 */
    audioTrackInfo: AudioTrackInfoSchema.nullable().default(null),
  })
  .strict();
/** 生成媒体记录；空的尺寸、时长或帧率表示未探测或媒体类型不适用。 */
export type GeneratedMedia = z.infer<typeof GeneratedMediaSchema>;

/**
 * `accepted` 表示远端已接单，jobId 应立即保存；`succeeded` 表示媒体已下载并计算哈希。
 * `generated_with_audio` 还保证媒体含原生音轨；`failed` 保留提交是否被接受的信息。
 * `submission_unknown` 表示收到回执前超时，必须用 requestKey 或查询 provider 恢复，不能盲目重提。
 */
export const GenerationOutcomeSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("accepted"), jobId: z.string().min(1).max(200) }).strict(),
  z.object({ state: z.literal("succeeded"), media: GeneratedMediaSchema }).strict(),
  z
    .object({
      state: z.literal("generated_with_audio"),
      media: GeneratedMediaSchema,
    })
    .strict(),
  z
    .object({
      state: z.literal("failed"),
      code: z.string().min(1).max(100),
      accepted: z.boolean(),
      message: z.string().max(2000).optional(),
      remoteJobId: z.string().min(1).max(200).optional(),
    })
    .strict(),
  z
    .object({
      state: z.literal("submission_unknown"),
      /** 提交时刻，单位 ms。 */
      submittedAtMs: z.number().int().nonnegative(),
      requestKey: z.string().min(1).max(200).optional(),
    })
    .strict(),
]);
/** 提交、生成成功、失败及提交状态未知的显式结果分支。 */
export type GenerationOutcome = z.infer<typeof GenerationOutcomeSchema>;

/** 判断结果是否已进入成功或失败终态；accepted 与 submission_unknown 仍需继续恢复。 */
export function isOutcomeTerminal(
  outcome: GenerationOutcome,
): outcome is Extract<
  GenerationOutcome,
  { state: "succeeded" | "generated_with_audio" | "failed" }
> {
  return (
    outcome.state === "succeeded" ||
    outcome.state === "generated_with_audio" ||
    outcome.state === "failed"
  );
}

/**
 * 把失败结果折算成统一错误码：`failed` 一律返回 `invalid_input`，不读取 `outcome.code`。
 * `accepted`、`succeeded`、`generated_with_audio` 与 `submission_unknown` 返回 null，表示还要继续恢复。
 */
export function outcomeErrorCode(outcome: GenerationOutcome): ProductionErrorCode | null {
  return outcome.state === "failed" ? "invalid_input" : null;
}
