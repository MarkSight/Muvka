/**
 * 资产及其视觉规格的共享数据契约，负责在存储、服务端和客户端之间统一校验口径。
 * 旧的 structured JSON 保持开放；视觉规格单独版本化，避免新契约改写遗留数据。
 */
import { z } from "zod";
import { AssetType, DerivationKind, GenerationState } from "./enums.js";
import { DEFAULT_RESOLUTION, DEFAULT_VIDEO_RATIO } from "./projectOptions.js";

/**
 * 从资产参考图提取并保存的结构化视觉证据。
 * 该卡片不绑定 provider；provider 负责产出，提示词组装层再决定如何映射到具体引擎。
 */
export const AssetFeatureCardSchema = z
  .object({
    subjectType: z.string().min(1),
    silhouette: z.string().min(1),
    palette: z.array(z.string().min(1)),
    costumeDetails: z.array(z.string().min(1)),
    props: z.array(z.string().min(1)),
    signatureMarks: z.array(z.string().min(1)),
    negativeTraits: z.array(z.string().min(1)),
    recommendedShotSizes: z.array(z.string().min(1)),
    lightingNotes: z.string().min(1),
    source: z.enum(["vision", "text_fallback"]),
    confidence: z.enum(["high", "medium", "low"]),
    modelId: z.string(),
    imageSha256: z.string(),
    promptVersion: z.string(),
    reusedFrom: z.string().min(1).optional(),
  })
  .strict();
/** 资产参考图的结构化视觉摘要，供后续提示词组装复用。 */
export type AssetFeatureCard = z.infer<typeof AssetFeatureCardSchema>;

/** structured 中允许的来源值；未识别旧值由补全逻辑回退到 imported。 */
export const AssetProvenanceSchema = z.enum(["imported", "synthesized"]);
/** `imported` 表示已有外部资产，`synthesized` 表示由本产品生成流程创建。 */
export type AssetProvenance = z.infer<typeof AssetProvenanceSchema>;

/**
 * 遗留资产的 structured 内容保持开放。
 * 单独解析此字段，避免增加视觉卡片契约时重写旧 JSON。
 */
export const AssetStructuredSchema = z.record(z.unknown()).default({});
/** 资产的开放式扩展数据；视觉规格通过独立的 visualSpec 键读取。 */
export type AssetStructured = z.infer<typeof AssetStructuredSchema>;

/** 可为资产视觉规格提供持久事实的来源类别；新增类别须能稳定定位并计算内容哈希。 */
export const AssetVisualSourceTypeSchema = z.enum([
  "story_setting",
  "character_setting",
  "world_setting",
  "episode_workspace",
  "script",
  "event_summary",
  "manual",
]);
/** 用于标记故事设定、剧本或人工输入等视觉事实来源的类别。 */
export type AssetVisualSourceType = z.infer<typeof AssetVisualSourceTypeSchema>;

/** 视觉事实的来源定位与内容版本，用于识别来源是否已变化。 */
export const AssetVisualSourceRefSchema = z
  .object({
    sourceType: AssetVisualSourceTypeSchema,
    sourceId: z.string().trim().min(1).max(256),
    contentHash: z.string().regex(/^[a-f0-9]{64}$/),
    episodeNumber: z.number().int().positive().optional(),
  })
  .strict();
/** 描述事实来源及其内容版本；来源内容变化时哈希随之变化。 */
export type AssetVisualSourceRef = z.infer<typeof AssetVisualSourceRefSchema>;

/** 按来源类型、来源 id、内容哈希和剧集号去重，保留首次出现的顺序。 */
function dedupeAssetVisualSourceRefs(
  refs: readonly AssetVisualSourceRef[],
): AssetVisualSourceRef[] {
  const unique = new Map<string, AssetVisualSourceRef>();
  for (const ref of refs) {
    const key = `${ref.sourceType}\u0000${ref.sourceId}\u0000${ref.contentHash}\u0000${ref.episodeNumber ?? ""}`;
    if (!unique.has(key)) unique.set(key, ref);
  }
  return [...unique.values()];
}

// 文本上限限制单条规格字段的持久化体积。
const visualText = z.string().trim().min(1).max(2_000);
// 可选文本字段：模型常把「无」写成空串，去空白后为空按缺省处理；必填字段不放宽。
const optionalVisualText = z.preprocess(
  (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
  visualText.optional(),
);
// 文本列表的条数上限；模型偶尔一次吐出 80 条特征，超出部分丢弃，不让整行（整单）失败。
const VISUAL_LIST_LIMIT = 64;

/**
 * 超过上限时先剔除空白字符串再保留前 64 条；未超限的数组原样交给后面的校验，
 * 所以 `[""]` 这类空串仍然报错，非字符串项也照常报错。
 */
function clampVisualList(value: unknown): unknown {
  if (!Array.isArray(value) || value.length <= VISUAL_LIST_LIMIT) return value;
  return value
    .filter((item) => typeof item !== "string" || item.trim() !== "")
    .slice(0, VISUAL_LIST_LIMIT);
}

const visualTextList = z.preprocess(
  clampVisualList,
  z.array(visualText).max(VISUAL_LIST_LIMIT).default([]),
);
const visualAliasList = z.preprocess(
  clampVisualList,
  z.array(z.string().trim().min(1).max(200)).max(VISUAL_LIST_LIMIT).default([]),
);
const assetVisualCommonShape = {
  version: z.literal(1),
  canonicalName: z.string().trim().min(1).max(200),
  aliases: visualAliasList,
  sourceRefs: z
    .array(AssetVisualSourceRefSchema)
    .max(256)
    .default([])
    .transform(dedupeAssetVisualSourceRefs),
  lockedFields: z.array(z.string().trim().min(1).max(100)).max(64).default([]),
  negativeTraits: visualTextList,
};

// 会被截断到上限的字段名（含通用的 aliases），与 visualTextList / visualAliasList 的使用点一致。
const clampedVisualListFields = [
  "aliases",
  "negativeTraits",
  "immutableTraits",
  "defaultCostume",
  "signatureMarks",
  "anchors",
  "zones",
  "entrances",
  "cameraAxes",
  "palette",
  "interactionConstraints",
] as const;

/** 一次截断的报告：字段路径、模型给的原条数、保留条数。 */
export interface TruncatedVisualList {
  path: string;
  originalCount: number;
  keptCount: number;
}

/**
 * 纯函数：报告原始（未校验）视觉规格里哪些文本列表会被截断，供调用方写诊断警告。
 * 与解析用的 `clampVisualList` 同口径；非对象输入返回空数组。
 */
export function truncatedVisualListPaths(raw: unknown, prefix = ""): TruncatedVisualList[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return [];
  const record = raw as Record<string, unknown>;
  const reports: TruncatedVisualList[] = [];
  for (const field of clampedVisualListFields) {
    const value = record[field];
    if (!Array.isArray(value) || value.length <= VISUAL_LIST_LIMIT) continue;
    reports.push({
      path: `${prefix}${field}`,
      originalCount: value.length,
      keptCount: (clampVisualList(value) as unknown[]).length,
    });
  }
  return reports;
}

/** 角色的身份特征、轮廓、服装与标志性细节。 */
export const CharacterVisualSpecSchema = z
  .object({
    ...assetVisualCommonShape,
    kind: z.literal("character"),
    immutableTraits: visualTextList,
    silhouette: optionalVisualText,
    face: optionalVisualText,
    bodyProportions: optionalVisualText,
    defaultCostume: visualTextList,
    signatureMarks: visualTextList,
  })
  .strict();

/** 场景的空间结构与默认环境视觉信息。 */
export const SceneVisualSpecSchema = z
  .object({
    ...assetVisualCommonShape,
    kind: z.literal("scene"),
    topology: optionalVisualText,
    anchors: visualTextList,
    zones: visualTextList,
    entrances: visualTextList,
    cameraAxes: visualTextList,
    defaultTimeOfDay: optionalVisualText,
    defaultWeather: optionalVisualText,
  })
  .strict();

/** 道具的外观、归属角色及交互约束。 */
export const PropVisualSpecSchema = z
  .object({
    ...assetVisualCommonShape,
    kind: z.literal("prop"),
    geometry: optionalVisualText,
    material: optionalVisualText,
    palette: visualTextList,
    scale: optionalVisualText,
    ownerCharacterIds: z.array(z.string().trim().min(1).max(200)).max(64).default([]),
    interactionConstraints: visualTextList,
  })
  .strict();

// 只有明确列出的规格字段可锁定，避免拼错字段名后静默失去锁定效果。
const lockableVisualFields = {
  character: new Set([
    "canonicalName",
    "aliases",
    "negativeTraits",
    "immutableTraits",
    "silhouette",
    "face",
    "bodyProportions",
    "defaultCostume",
    "signatureMarks",
  ]),
  scene: new Set([
    "canonicalName",
    "aliases",
    "negativeTraits",
    "topology",
    "anchors",
    "zones",
    "entrances",
    "cameraAxes",
    "defaultTimeOfDay",
    "defaultWeather",
  ]),
  prop: new Set([
    "canonicalName",
    "aliases",
    "negativeTraits",
    "geometry",
    "material",
    "palette",
    "scale",
    "ownerCharacterIds",
    "interactionConstraints",
  ]),
} as const;

/** 三类资产共用的版本化视觉规格校验器，并检查锁定字段合法性。 */
export const AssetVisualSpecSchema = z
  .discriminatedUnion("kind", [
    CharacterVisualSpecSchema,
    SceneVisualSpecSchema,
    PropVisualSpecSchema,
  ])
  .superRefine((spec, context) => {
    const seen = new Set<string>();
    for (const field of spec.lockedFields) {
      if (seen.has(field)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: `duplicate locked field: ${field}`,
          path: ["lockedFields"],
        });
      } else if (!lockableVisualFields[spec.kind].has(field)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: `unknown locked field for ${spec.kind}: ${field}`,
          path: ["lockedFields"],
        });
      }
      seen.add(field);
    }
  });
/** 上层资产操作可统一消费的角色、场景和道具视觉规格数据。 */
export type AssetVisualSpec = z.infer<typeof AssetVisualSpecSchema>;

/** 读取规格时区分缺失、格式错误和未来版本，调用方可据此选择安全降级。 */
export type AssetVisualSpecReadResult =
  | { status: "available"; value: AssetVisualSpec }
  | { status: "unavailable"; reason: "missing" | "invalid" | "unsupported_version" };

/**
 * 读取规范化视觉规格，不把格式错误或未来版本的数据伪装成空规格。
 * unavailable 的 reason 区分缺失、无效和暂不支持的版本。
 */
export function readAssetVisualSpec(
  structured: AssetStructured | undefined,
): AssetVisualSpecReadResult {
  const raw = structured?.visualSpec;
  if (raw === undefined) return { status: "unavailable", reason: "missing" };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { status: "unavailable", reason: "invalid" };
  }
  if ((raw as { version?: unknown }).version !== 1) {
    return { status: "unavailable", reason: "unsupported_version" };
  }
  const parsed = AssetVisualSpecSchema.safeParse(raw);
  return parsed.success
    ? { status: "available", value: parsed.data }
    : { status: "unavailable", reason: "invalid" };
}

/** 只替换 visualSpec，同时保留 structured 中所有无关的遗留键。 */
export function writeAssetVisualSpec(
  structured: AssetStructured | undefined,
  visualSpec: AssetVisualSpec,
): AssetStructured {
  return {
    ...(structured ?? {}),
    visualSpec: AssetVisualSpecSchema.parse(visualSpec),
  };
}

/** 合并并校验两组来源引用；重复项只保留第一次出现的位置。 */
export function mergeAssetVisualSourceRefs(
  current: readonly AssetVisualSourceRef[],
  incoming: readonly AssetVisualSourceRef[],
): AssetVisualSourceRef[] {
  return dedupeAssetVisualSourceRefs([
    ...current.map((ref) => AssetVisualSourceRefSchema.parse(ref)),
    ...incoming.map((ref) => AssetVisualSourceRefSchema.parse(ref)),
  ]);
}

/** 为资产补齐来源分类；已有合法值优先，非法或缺失值使用 fallback。 */
export function withAssetProvenance(
  structured: AssetStructured | undefined,
  fallback: AssetProvenance,
): AssetStructured {
  const value = structured ?? {};
  const provenance = AssetProvenanceSchema.safeParse(value.provenance);
  return { ...value, provenance: provenance.success ? provenance.data : fallback };
}

/**
 * > ⚠️ 非持久化契约：与 packages/db/src/schema.ts 对应表已漂移且当前无生产消费方；禁止用于解析数据库行。删除或收口见 2026-09-26 全仓审查台账。
 * 持久化资产的共享结构，供资产、生成与媒体工作流复用。
 */
export const AssetSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  type: AssetType,
  name: z.string(),
  description: z.string().default(""),
  prompt: z.string().default(""),
  referenceImagePath: z.string().nullable().default(null),
  generatedImagePath: z.string().nullable().default(null),
  generationState: GenerationState.default("idle"),
  errorReason: z.string().nullable().default(null),
  relatedScriptIds: z.array(z.string()).default([]),
  relatedStoryboardIds: z.array(z.string()).default([]),
  /** 绑定的音色 profile（`voice_profiles.id`）；同一项目内一个音色只属于一个角色。 */
  voiceProfileId: z.string().nullable().default(null),
  /** 音色锁定时刻，epoch ms；非空 = 锁定，自动匹配跳过该角色。 */
  voiceLockedAt: z.number().nullable().default(null),
  voiceBindState: GenerationState.default("idle"),
  /** 用户确认过的角色设定板图；与当前设定图一致才算已确认，见 `isCharacterSheetUnconfirmed`。 */
  sheetConfirmedImagePath: z.string().nullable().default(null),
  filePath: z.string().nullable().default(null),
  structured: AssetStructuredSchema.transform((value) => withAssetProvenance(value, "imported")),
  createdAt: z.number(),
  updatedAt: z.number(),
});
/** 以 projectId 归属的资产记录，包含关联脚本、分镜及生成状态。 */
export type Asset = z.infer<typeof AssetSchema>;

/** 角色设定板确认判定的最小输入，数据库行与共享 schema 都满足。 */
export type CharacterSheetState = {
  type: string;
  generatedImagePath: string | null;
  referenceImagePath: string | null;
  sheetConfirmedImagePath: string | null;
};

/** 当前设定板图：生成图优先，没有生成过时用用户上传的参考图；都没有返回 null。 */
export function characterSheetLocation(
  asset: Pick<CharacterSheetState, "generatedImagePath" | "referenceImagePath">,
): string | null {
  return asset.generatedImagePath ?? asset.referenceImagePath;
}

/**
 * 角色设定板是否仍待人工确认：只有角色类受门控，且确认记录必须等于当前设定板图。
 * 重新生成会改变当前图，所以旧确认自动失效，不需要额外的重置写入。
 */
export function isCharacterSheetUnconfirmed(asset: CharacterSheetState): boolean {
  if (asset.type !== "character") return false;
  const location = characterSheetLocation(asset);
  return location === null || asset.sheetConfirmedImagePath !== location;
}

/**
 * > ⚠️ 非持久化契约：与 packages/db/src/schema.ts 对应表已漂移且当前无生产消费方；禁止用于解析数据库行。删除或收口见 2026-09-26 全仓审查台账。
 * 基础资产的变体，例如更换服装、受伤状态或夜间版本。
 * 变体独立保存提示词、参考图和生成结果，以便跨分镜保持角色与镜头连续性。
 */
export const DerivedAssetSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  baseAssetId: z.string(),
  kind: DerivationKind,
  name: z.string(),
  prompt: z.string().default(""),
  referenceImagePath: z.string().nullable().default(null),
  generatedImagePath: z.string().nullable().default(null),
  generationState: GenerationState.default("idle"),
  errorReason: z.string().nullable().default(null),
  /** 该变体的适用场景，例如第三集的夜间追逐。 */
  usageScenario: z.string().default(""),
  createdAt: z.number(),
});
/** 通过 baseAssetId 关联基础身份、但保留独立生成状态的变体记录。 */
export type DerivedAsset = z.infer<typeof DerivedAssetSchema>;

/**
 * > ⚠️ 非持久化契约：与 packages/db/src/schema.ts 对应表已漂移且当前无生产消费方；禁止用于解析数据库行。删除或收口见 2026-09-26 全仓审查台账。
 * 已保存的图片工作流运行：参考图、提示词、模型与风格生成一张图片。
 */
export const ImageFlowSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string().default(""),
  referenceImagePaths: z.array(z.string()).default([]),
  prompt: z.string(),
  model: z.string(),
  aspectRatio: z.string().default(DEFAULT_VIDEO_RATIO),
  quality: z.string().default(DEFAULT_RESOLUTION),
  styleNote: z.string().default(""),
  resultImagePath: z.string().nullable().default(null),
  state: GenerationState.default("idle"),
  errorReason: z.string().nullable().default(null),
  /** 工作流编辑的目标类别，如资产、变体、分镜或关键帧。 */
  targetKind: z.string().nullable().default(null),
  targetId: z.string().nullable().default(null),
  createdAt: z.number(),
});
/** 图片生成配置与可空结果路径；尚未生成时 resultImagePath 为 null。 */
export type ImageFlow = z.infer<typeof ImageFlowSchema>;
