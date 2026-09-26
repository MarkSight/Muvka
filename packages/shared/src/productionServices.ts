/**
 * 定义 production worker 使用的封闭服务端口、输入输出数据和场景模块边界。
 * 服务装配不提供成功桩；未接线端口会明确失败。
 */
import { z } from "zod";
import {
  type CreativePlan,
  type GenerationMode,
  NonNegativeIntSchema,
  PlanIdSchema,
  type PlanPatch,
  PlanPatchSchema,
  type ProductionResult,
  RationalFpsSchema,
} from "./creativePlan.js";
import {
  type CapabilityProfile,
  CapabilityProfileSchema,
  type GeneratedMediaSchema,
  type GenerationOutcomeSchema,
  type GenerationSnapshotSchema,
  type MaterialManifestSchema,
} from "./productionMedia.js";
import type { QualityEvidenceSchema, RepairProposalSchema } from "./productionQuality.js";
import type { BudgetViewSchema } from "./productionRun.js";

/**
 * PORTS — E 的 worker 消费的服务边界，见 `docs/backlogs/2026-09-06-unified-creation/contracts.md` §PORTS。
 * A 定义输入输出；每个端口由 C/D/F/B/G/H 中一个模块负责，只有 E 最终装配这些端口。
 *
 * 端口集合是封闭的，不是插件注册表。未接线端口调用时会抛错，避免 E-06 把桩误当成可运行路径。
 */

// ── 共享请求数据 ────────────────────────────────────────────────────────────

/** 提供给规划模块的有限上下文切片。 */
export const PlanSliceSchema = z
  .object({
    goal: z.string().min(1).max(4000),
    shotIds: z.array(PlanIdSchema).max(500).default([]),
    groupIds: z.array(PlanIdSchema).max(500).default([]),
    anchorIds: z.array(PlanIdSchema).max(200).default([]),
    factIds: z.array(PlanIdSchema).max(200).default([]),
    /** 有长度上限的周边上下文，例如相邻场景摘要。 */
    contextNotes: z.string().max(8000).default(""),
  })
  .strict();
/** 规划请求中允许读取的目标与相关实体 id。 */
export type PlanSlice = z.infer<typeof PlanSliceSchema>;

/** 指明素材准备阶段无法填补的角色或主体缺口。 */
export const MaterialGapSchema = z
  .object({
    semanticRole: z.string().min(1).max(100),
    /** null 表示缺口不归属于单个主体。 */
    subjectId: PlanIdSchema.nullable(),
    reason: z.string().min(1).max(2000),
  })
  .strict();
/** 供调用方决定补素材或暂停生成的缺口说明。 */
export type MaterialGap = z.infer<typeof MaterialGapSchema>;

/** 指向已合成时间线的版本和媒体时长信息。 */
export const TimelineRefSchema = z
  .object({
    timelineId: PlanIdSchema,
    revision: NonNegativeIntSchema,
    /** 合成时间线的有理数帧率。 */
    fps: RationalFpsSchema,
    /** 时间线时长，单位 ms。 */
    durationMs: z.number().int().positive(),
  })
  .strict();
/** 带版本的时间线引用。 */
export type TimelineRef = z.infer<typeof TimelineRefSchema>;

/** 指向已持久化交付物及其播放器、下载位置的引用。 */
export const ArtifactRefSchema = z
  .object({
    artifactId: PlanIdSchema,
    kind: z.enum(["main", "episode", "variant", "attachment"]),
    /** null 表示此交付物未关联生成候选项。 */
    candidateId: PlanIdSchema.nullable().default(null),
    /** null 表示此交付物不来自时间线合成。 */
    timelineId: PlanIdSchema.nullable().default(null),
    planRevision: NonNegativeIntSchema,
    /** 已持久化文件的内容哈希；播放器与下载端必须引用同一值。 */
    contentHash: z.string().min(1).max(256),
    location: z
      .object({ kind: z.enum(["local_path", "remote_url"]), value: z.string().min(1).max(2000) })
      .strict(),
    /** 媒体时长，单位 ms；静态交付物可为 0。 */
    durationMs: z.number().int().nonnegative(),
    /** 媒体宽度，单位 px；null 表示未提供或不适用。 */
    widthPx: z.number().int().positive().nullable().default(null),
    /** 媒体高度，单位 px；null 表示未提供或不适用。 */
    heightPx: z.number().int().positive().nullable().default(null),
    /** 帧率；null 表示未提供或媒体没有帧率。 */
    fps: RationalFpsSchema.nullable().default(null),
    tracks: z.array(z.string().min(1).max(100)).max(20).default([]),
    /** 支持该交付物的质量门禁记录；null 表示没有关联记录。 */
    gateRef: z.string().min(1).max(256).nullable().default(null),
    /** 源自其他交付物时记录其修订；null 表示没有派生来源。 */
    derivedFrom: z
      .object({ artifactId: PlanIdSchema, revision: NonNegativeIntSchema })
      .strict()
      .nullable()
      .default(null),
  })
  .strict();
/** 播放器、下载和修订比较共同使用的交付物元数据。 */
export type ArtifactRef = z.infer<typeof ArtifactRefSchema>;

// ── 封闭的服务端口集合 ──────────────────────────────────────────────────────

/** 运行时装配端口的唯一白名单，与 ProductionServices 成员保持一致。 */
export const PRODUCTION_SERVICE_KEYS = [
  "planSkillRunner",
  "commitPlan",
  "prepareMaterials",
  "compileRequest",
  "submitGeneration",
  "assessQuality",
  "planRepair",
  "renderTimeline",
] as const;
/** 生产服务端口的封闭白名单，共 8 个阶段接口。 */
export type ProductionServiceKey = (typeof PRODUCTION_SERVICE_KEYS)[number];

/** C — 执行有界规划或修复 skill，并返回待校验提案。 */
export type PlanSkillRunnerPort = (input: {
  kind: "plan" | "repair";
  planRef: { planId: string; revision: number };
  slice: PlanSlice;
  allowedTools: readonly string[];
}) => Promise<
  ProductionResult<{ patch?: PlanPatch; repair?: z.infer<typeof RepairProposalSchema> }>
>;

/** D — 以 CAS 提交已校验补丁，并返回受影响对象闭包。 */
export type CommitPlanPort = (input: {
  patch: PlanPatch;
  actor: string;
}) => Promise<
  ProductionResult<{
    planId: string;
    revision: number;
    invalidated: {
      shots: string[];
      groups: string[];
      anchors: string[];
      deliverables: string[];
    };
  }>
>;

/** F — 为一个生成组准备素材，返回清单或明确缺口。 */
export type PrepareMaterialsPort = (input: {
  planRef: { planId: string; revision: number };
  groupId: string;
  profile: CapabilityProfile | null;
}) => Promise<
  ProductionResult<
    | { status: "ready"; manifest: z.infer<typeof MaterialManifestSchema> }
    | { status: "gaps"; gaps: MaterialGap[] }
  >
>;

/** B — 从上下文切片、素材清单和能力档案编译冻结请求。 */
export type CompileRequestPort = (input: {
  planRef: { planId: string; revision: number };
  groupId: string;
  manifest: z.infer<typeof MaterialManifestSchema>;
  profile: CapabilityProfile;
}) => Promise<ProductionResult<{ snapshot: z.infer<typeof GenerationSnapshotSchema> }>>;

/** B/E — 提交冻结快照并返回明确的生成结果分支。 */
export type SubmitGenerationPort = (input: {
  snapshot: z.infer<typeof GenerationSnapshotSchema>;
}) => Promise<ProductionResult<{ outcome: z.infer<typeof GenerationOutcomeSchema> }>>;

/** G — 检查实际媒体；证据不足时可返回 uncertain，不能伪造 pass。 */
export type AssessQualityPort = (input: {
  snapshot: z.infer<typeof GenerationSnapshotSchema>;
  media: z.infer<typeof GeneratedMediaSchema>;
}) => Promise<ProductionResult<{ evidences: z.infer<typeof QualityEvidenceSchema>[] }>>;

/** G — 提出一项具体且有界的修复方案，交由 E 授权。 */
export type PlanRepairPort = (input: {
  snapshot: z.infer<typeof GenerationSnapshotSchema>;
  evidences: z.infer<typeof QualityEvidenceSchema>[];
  attempt: number;
  budgetView: z.infer<typeof BudgetViewSchema>;
}) => Promise<ProductionResult<{ proposal: z.infer<typeof RepairProposalSchema> }>>;

/** H — 合成音频、时间线和图层，并持久化交付物。 */
export type RenderTimelinePort = (input: {
  planRef: { planId: string; revision: number };
  timeline: TimelineRef;
}) => Promise<ProductionResult<{ artifact: ArtifactRef }>>;

/** 每个生产阶段的必需端口；缺少实现时调用会由失败桩明确报错。 */
export interface ProductionServices {
  planSkillRunner: PlanSkillRunnerPort;
  commitPlan: CommitPlanPort;
  prepareMaterials: PrepareMaterialsPort;
  compileRequest: CompileRequestPort;
  submitGeneration: SubmitGenerationPort;
  assessQuality: AssessQualityPort;
  planRepair: PlanRepairPort;
  renderTimeline: RenderTimelinePort;
}

/** 失败桩上的非枚举标记；`isServiceWired` 靠它区分桩与真实实现。 */
const UNWIRED_FLAG = "__unwired_production_service";

/** 创建调用即失败的端口，并标记其 key 供装配后检测。 */
function notWired(key: ProductionServiceKey): () => Promise<never> {
  const unwired = async () => {
    throw new Error(`production service "${key}" is not wired`);
  };
  Object.defineProperty(unwired, UNWIRED_FLAG, { value: key, enumerable: false });
  return unwired;
}

/**
 * 为一个 worker 进程组装服务对象。
 * 缺失端口在每次调用时都抛出带端口名的错误；测试必须逐端口注入 fake。
 */
export function createProductionServices(
  overrides: Partial<ProductionServices> = {},
): ProductionServices {
  const services = {} as Record<ProductionServiceKey, unknown>;
  for (const key of PRODUCTION_SERVICE_KEYS) {
    services[key] = overrides[key] ?? notWired(key);
  }
  return services as ProductionServices;
}

/** 检查指定端口是否为真实实现，而不是装配函数生成的失败桩。 */
export function isServiceWired(services: ProductionServices, key: ProductionServiceKey): boolean {
  return (
    (services[key] as Partial<Record<typeof UNWIRED_FLAG, unknown>>)[UNWIRED_FLAG] === undefined
  );
}

// ── 场景生产模块：J/K/L 三类专业场景 ─────────────────────────────────────────

/** 场景校验可查询的可信素材与事实；模块只读此目录，持久化由调用方负责。 */
export interface SourceCatalog {
  /** 已验证或批准的媒体资产 id 到内容哈希的映射。 */
  trustedAssetIds: Readonly<Record<string, string>>;
  /** 可用作改编来源的小说 id。 */
  novelIds: readonly string[];
  /** 当前状态为 verified 的事实 id。 */
  verifiedFactIds: readonly string[];
  /** 被明确标记为 unknown 的事实 id。 */
  unknownFactIds: readonly string[];
}

/** 标识计划问题类别并可选指出对应字段。 */
export interface PlanValidationIssue {
  code: string;
  message: string;
  field?: string;
}

/** 场景计划校验结论；errors 阻断计划，warnings 提醒但不单独判为无效。 */
export interface PlanValidation {
  valid: boolean;
  errors: PlanValidationIssue[];
  warnings: PlanValidationIssue[];
}

/** 单个生成组需要的模式、可信素材策略与锚点。 */
export interface ProductionGroupRequirement {
  groupId: string;
  mode: GenerationMode;
  /** 可信素材要求；该组必须复用真实媒体，不能由 AI 生成替代。 */
  requiresTrustedMedia: boolean;
  requiredAnchorIds: string[];
  notes: string[];
}

/** 场景计划拆分出的生成组要求及全局能力提示。 */
export interface ProductionRequirements {
  groups: ProductionGroupRequirement[];
  /** 全局能力提示，例如缺少图片模型时只能使用文生视频。 */
  capabilityNotes: string[];
}

/** 一个场景要求的质量检查类别、稳定 id 和适用目标。 */
export interface QualityRequirement {
  /** 取值与 `productionQuality.ts` 的 `QualityCheckKind` 一致；这里用字面量联合，改动时两处同步。 */
  kind: "technical" | "identity" | "fact" | "audio" | "timeline";
  /** 在当前场景范围内稳定的要求 id。 */
  requirementId: string;
  required: boolean;
  description: string;
  /** 此要求适用的目标 id 范围。 */
  targetIds: string[];
}

/**
 * 一个场景的专业语义。实现必须是纯逻辑，不访问队列、不批准费用、不写计划也不联网；
 * 见 `docs/backlogs/2026-09-06-unified-creation/contracts.md` §ScenarioProductionModule。
 * J/K/L 实现场景模块，D 负责注册。
 */
export interface ScenarioProductionModule {
  scenario: CreativePlan["scenario"];
  validate(plan: CreativePlan, sources: SourceCatalog): ProductionResult<PlanValidation>;
  planRequirements(
    plan: CreativePlan,
    capabilities: { imageModelAvailable: boolean; videoModes: readonly GenerationMode[] },
  ): ProductionResult<ProductionRequirements>;
  qualityRequirements(plan: CreativePlan): ProductionResult<QualityRequirement[]>;
}
