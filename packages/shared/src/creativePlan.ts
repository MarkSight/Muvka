/** 三类生产场景共用的版本化创作方案 schema、校验器与补丁契约。 */
import { z } from "zod";

/**
 * 三种生产场景共用版本化创作方案：`comic_drama`、`game_promo`、`ad_series`。
 * 一份方案是一次生产委托的语义事实来源；分镜和轨道是它的可执行投影。
 * 见 docs/designs/2026-09-06-统一创作生产系统设计.md 第 11 节。
 *
 * 各场景共用以下约束：
 * - `format`、`schemaVersion`、`revision` 必填；缺少明确版本就拒绝，不猜测。
 * - `scenario` 是严格的判别联合：`comic_drama` 带场景和台词；`game_promo` 区分真实玩法证据与概念镜头；
 *   `ad_series` 的产品主张必须有事实来源。
 * - 时长均为整数毫秒。精确媒体边界用有理数 fps 和帧索引表示；provider 的秒数和帧网格只在适配层换算，
 *   不在方案内换算。
 * - 锚点引用现有资产版本（`assetId`、`revision`、`contentHash`），不把媒体内容复制进方案。
 * - 事实带值、来源和状态；仅有用户确认，不能把推断事实提升为已核实。
 *
 * 兼容读取旧的 `shooting_plan` 和新的 `视听创作方案` 类型。
 * 新格式在基础 schema 上增加 `intent`、`shotLevel`、`executionLevel`；这些字段均可选，旧方案仍可读取。
 */

// ── 视听创作方案名称 ───────────────────────────────────────────────────────────────

/** 视听创作方案的中文展示名。 */
export const CREATIVE_PLAN_DISPLAY_NAME = "视听创作方案" as const;
/** 视听创作方案的英文展示名，供英文界面使用。 */
export const CREATIVE_PLAN_DISPLAY_NAME_EN = "Audio-Visual Creative Plan" as const;
/** 读取方案类型时接受的历史别名；新写入应使用当前类型名。 */
export const CREATIVE_PLAN_READ_ALIASES = ["shooting_plan", "视听创作方案"] as const;

// ── 共享结果契约 ─────────────────────────────────────────────────────────────────

/** 六类共享输入错误；每类都应保留失败样例以锁定错误分类。 */
export const PRODUCTION_ERROR_CODES = [
  "invalid_input",
  "out_of_range",
  "reference_unavailable",
  "stale_revision",
  "unsupported_version",
  "invalid_unit",
] as const;
/** 生产流程可返回的稳定错误码。 */
export type ProductionErrorCode = (typeof PRODUCTION_ERROR_CODES)[number];

/** 可序列化的成功值或带错误码、恢复提示和详情的失败结果。 */
export type ProductionResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: ProductionErrorCode;
      message: string;
      recoverable: boolean;
      details: Record<string, unknown>;
    };

/** 将成功值包装为生产流程统一结果。 */
export function productionOk<T>(value: T): ProductionResult<T> {
  return { ok: true, value };
}

/** 构造可序列化失败结果；未指定时默认为可恢复且详情为空。 */
export function productionError<T>(
  code: ProductionErrorCode,
  message: string,
  options?: { recoverable?: boolean; details?: Record<string, unknown> },
): ProductionResult<T> {
  return {
    ok: false,
    code,
    message,
    recoverable: options?.recoverable ?? true,
    details: options?.details ?? {},
  };
}

// ── 数值边界 ───────────────────────────────────────────────────────────────────

/** 方案内单段时长上限，单位为毫秒；超出 15 分钟必须拒绝。 */
export const CREATIVE_PLAN_MAX_DURATION_MS = 15 * 60 * 1000;
export const CREATIVE_PLAN_MAX_FACTS = 2000;
export const CREATIVE_PLAN_MAX_ANCHORS = 500;
export const CREATIVE_PLAN_MAX_SCENES = 1000;
export const CREATIVE_PLAN_MAX_LINES_PER_SCENE = 500;
export const CREATIVE_PLAN_MAX_SHOTS = 5000;
export const CREATIVE_PLAN_MAX_GROUPS = 2000;
export const CREATIVE_PLAN_MAX_DELIVERABLES = 500;
export const CREATIVE_PLAN_MAX_CONSTRAINTS = 200;
export const CREATIVE_PLAN_MAX_PATCH_OPS = 500;
/** 方案中最长的自由文本上限，brief.idea 用于保留用户原话。 */
export const CREATIVE_PLAN_MAX_TEXT = 20000;

/** 严格正整数 schema，禁止将小数或零静默转换。 */
export const PositiveIntSchema = z.number().int().positive();
/** 允许零的整数 schema，用于时间偏移、修订号和顺序号。 */
export const NonNegativeIntSchema = z.number().int().nonnegative();

/** 方案内引用的非空标识符及长度上限。 */
export const PlanIdSchema = z.string().min(1).max(128);

/** 受调用方长度上限约束的文本 schema 工厂。 */
export const PlanTextSchema = (max: number) => z.string().max(max);

// ── 格式版本与场景分支 ──────────────────────────────────────────────────────────────

/** 方案持久化格式标记；读取时不得猜测缺失或未知格式。 */
export const CREATIVE_PLAN_FORMAT = "creative_plan_v1" as const;
/** 当前 schema 版本；结构升级时通过显式版本迁移处理。 */
export const CREATIVE_PLAN_SCHEMA_VERSION = 1 as const;
/** 固定当前格式标记的 schema。 */
export const CreativePlanFormatSchema = z.literal(CREATIVE_PLAN_FORMAT);
/** 固定当前结构版本的 schema。 */
export const CreativePlanSchemaVersionSchema = z.literal(CREATIVE_PLAN_SCHEMA_VERSION);

/** 三类生产场景的封闭联合，解析时据此选择对应 story 结构。 */
export const PlanScenarioSchema = z.enum(["comic_drama", "game_promo", "ad_series"]);
/** 供 CreativePlan.scenario 选择故事分支的场景类型。 */
export type PlanScenario = z.infer<typeof PlanScenarioSchema>;

// ── 创作简报 ───────────────────────────────────────────────────────────────────

/**
 * 显式记录创作来源：`idea` 为原创，`novel` 为小说改编，`mixed` 为原创与小说素材结合。
 * 来源由方案本身声明，不从场景对象图推断；旧推断只留在 `scenario.ts`。
 */
export const IdeaSourceSchema = z.object({ kind: z.literal("idea") }).strict();
export const NovelSourceSchema = z
  .object({
    kind: z.literal("novel"),
    novelId: PlanIdSchema,
    chapterIds: z.array(PlanIdSchema).max(5000).default([]),
  })
  .strict();
export const MixedSourceSchema = z
  .object({
    kind: z.literal("mixed"),
    novelId: PlanIdSchema,
    chapterIds: z.array(PlanIdSchema).max(5000).default([]),
  })
  .strict();
/** 按 kind 严格选择原创、小说改编或混合来源，避免从故事结构猜来源。 */
export const PlanSourceSchema = z.discriminatedUnion("kind", [
  IdeaSourceSchema,
  NovelSourceSchema,
  MixedSourceSchema,
]);
/** 消费方按 kind 分支读取 brief.source 时使用的联合类型。 */
export type PlanSource = z.infer<typeof PlanSourceSchema>;
/** 原创来源，不要求关联小说。 */
export type IdeaSource = z.infer<typeof IdeaSourceSchema>;
/** 小说改编来源及其章节引用。 */
export type NovelSource = z.infer<typeof NovelSourceSchema>;
/** 同时引用原创想法和小说章节的来源。 */
export type MixedSource = z.infer<typeof MixedSourceSchema>;

export const PlanConstraintSchema = z
  .object({
    id: PlanIdSchema,
    /** 制作必须遵守的硬约束，例如品牌名不可改写。 */
    text: z.string().min(1).max(2000),
  })
  .strict();
/** 生产过程中必须遵守的一条硬约束。 */
export type PlanConstraint = z.infer<typeof PlanConstraintSchema>;

/** 内容语言使用 BCP-47 风格标签，独立于界面语言。 */
const ContentLocaleSchema = z.string().regex(/^[a-zA-Z]{2,8}(-[a-zA-Z0-9]{1,8})*$/, {
  message: "brief.contentLocale must be a BCP-47 tag",
});

export const PlanBriefSchema = z
  .object({
    /** 用户描述创作需求的原始文字，保留其表达供后续生产使用。 */
    idea: z.string().min(1).max(CREATIVE_PLAN_MAX_TEXT),
    source: PlanSourceSchema,
    goal: z.string().min(1).max(2000),
    contentLocale: ContentLocaleSchema,
    constraints: z.array(PlanConstraintSchema).max(CREATIVE_PLAN_MAX_CONSTRAINTS).default([]),
  })
  .strict();
/** 记录创作原意、来源和生产边界的方案 brief。 */
export type PlanBrief = z.infer<typeof PlanBriefSchema>;

// ── 事实与可信状态 ────────────────────────────────────────────────────────────────

/**
 * `provided_unverified` 表示用户提供但未独立核实；`verified` 必须有证据来源，用户确认本身不算证据。
 * `creative_setting` 是作者设定；`inferred` 是系统推断且必须保留该标记；缺失信息记为 `unknown`，不造占位事实。
 */
export const FactStatusSchema = z.enum([
  "provided_unverified",
  "verified",
  "creative_setting",
  "inferred",
  "unknown",
]);
/** 标明事实来自用户、证据、创作设定、推断或有意留空。 */
export type FactStatus = z.infer<typeof FactStatusSchema>;

export const FactSchema = z
  .object({
    id: PlanIdSchema,
    value: z.union([z.string().max(2000), z.number(), z.boolean()]),
    /** 事实来源，可记录用户输入、URL、章节引用或系统推断。 */
    source: PlanTextSchema(2000),
    status: FactStatusSchema,
    note: PlanTextSchema(2000).optional(),
  })
  .strict();
/** 同时保留事实值、来源和可信状态，避免推断被误作证据。 */
export type Fact = z.infer<typeof FactSchema>;

// ── 资产锚点 ───────────────────────────────────────────────────────────────────

/** 锚点保护的身份、风格、场景或声音维度。 */
export const AnchorKindSchema = z.enum(["identity", "style", "scene", "voice"]);
/** AnchorRef.kind 可使用的引用类别。 */
export type AnchorKind = z.infer<typeof AnchorKindSchema>;

export const AnchorRefSchema = z
  .object({
    id: PlanIdSchema,
    kind: AnchorKindSchema,
    /** 锚点固定到的已有资产；方案只保存引用，不复制媒体内容。 */
    assetId: PlanIdSchema,
    candidateId: PlanIdSchema.optional(),
    /** 绑定资产的正修订号，确保锚点指向真实版本。 */
    revision: PositiveIntSchema,
    /** 被固定媒体的内容哈希；空哈希无法区分素材版本。 */
    contentHash: z.string().min(1).max(256),
    /** 必须保持不变的属性，例如面部或包装结构。 */
    immutableParts: z.array(z.string().min(1).max(200)).max(64).default([]),
    /** 允许随镜头或集数变化的属性，例如服装或光线。 */
    mutableParts: z.array(z.string().min(1).max(200)).max(64).default([]),
  })
  .strict();
/** 指向具体资产版本并声明可变与不可变属性的锚点。 */
export type AnchorRef = z.infer<typeof AnchorRefSchema>;

// ── 场景故事 ───────────────────────────────────────────────────────────────────

export const ComicLineSchema = z
  .object({
    id: PlanIdSchema,
    /** 发言角色标识；旁白可使用专用角色标识。 */
    speakerCharacterId: PlanIdSchema,
    text: z.string().min(1).max(2000),
  })
  .strict();
/** 漫画场景中的对白或旁白行。 */
export type ComicLine = z.infer<typeof ComicLineSchema>;

export const ComicSceneSchema = z
  .object({
    id: PlanIdSchema,
    /** 可留空的展示标题；剧情主体保存在 summary。 */
    title: PlanTextSchema(200).default(""),
    /** 场景发生的剧情摘要，是镜头引用该场景时的语义依据。 */
    summary: z.string().min(1).max(4000),
    /** 本场景涉及的角色 ID，供镜头与资产引用保持同一身份。 */
    characterIds: z.array(PlanIdSchema).max(100).default([]),
    /** 本场景的对白行；镜头可按 ID 选择要说出的台词。 */
    lines: z.array(ComicLineSchema).max(CREATIVE_PLAN_MAX_LINES_PER_SCENE).default([]),
    /** 场景地点可为空，避免把未确定地点伪造成已知事实。 */
    location: PlanTextSchema(200).default(""),
  })
  .strict();
/** 包含角色、对白和地点的漫画剧情场景。 */
export type ComicScene = z.infer<typeof ComicSceneSchema>;

export const ComicStorySchema = z
  .object({ scenes: z.array(ComicSceneSchema).min(1).max(CREATIVE_PLAN_MAX_SCENES) })
  .strict();
/** 至少包含一个场景的漫画剧情。 */
export type ComicStory = z.infer<typeof ComicStorySchema>;

/** `real_gameplay_proof` 专指真实实机证据，其余场景均为概念表现，二者不可混作实录。 */
export const GamePromoSceneKindSchema = z.enum([
  "hook",
  "selling_point",
  "real_gameplay_proof",
  "concept",
  "brand_end",
  "cta",
]);
/** 用于区分真实录制证据和概念表现的场景类型。 */
export type GamePromoSceneKind = z.infer<typeof GamePromoSceneKindSchema>;

/** 游戏宣传场景；proofAssetId 只允许绑定真实实机片段。 */
export const GamePromoSceneSchema = z
  .object({
    id: PlanIdSchema,
    kind: GamePromoSceneKindSchema,
    /** 场景画面意图；真实实机镜头应同时提供 proofAssetId。 */
    description: z.string().min(1).max(4000),
    /** 此实机证据场景直接使用的可信录制片段。 */
    proofAssetId: PlanIdSchema.optional(),
    /** 该镜头证明或呈现的卖点；不替代全片唯一 sellingPoint。 */
    sellingPoint: PlanTextSchema(2000).optional(),
  })
  .strict()
  .superRefine((scene, ctx) => {
    if (scene.kind === "real_gameplay_proof" && scene.proofAssetId === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["proofAssetId"],
        message: "real_gameplay_proof_requires_proof_asset",
      });
    }
    if (scene.kind !== "real_gameplay_proof" && scene.proofAssetId !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["proofAssetId"],
        message: "proof_asset_only_allowed_for_real_gameplay_proof",
      });
    }
  });
/** 场景消费者使用的类型；proofAssetId 只在实机证据分支有值。 */
export type GamePromoScene = z.infer<typeof GamePromoSceneSchema>;

/** 游戏宣传片只描述一个主目标和一个主卖点，避免拼接多套模板。 */
export const GamePromoStorySchema = z
  .object({
    /** 全片唯一主目标，避免把多套宣传模板拼在一起。 */
    primaryGoal: z.string().min(1).max(2000),
    /** 本片需要证明的唯一主卖点。 */
    sellingPoint: z.string().min(1).max(2000),
    /** 按叙事顺序排列的宣传场景。 */
    scenes: z.array(GamePromoSceneSchema).min(1).max(CREATIVE_PLAN_MAX_SCENES),
    /** 用户在游戏宣传片末尾看到的行动号召文案。 */
    cta: z.object({ text: z.string().min(1).max(500) }).strict(),
  })
  .strict();
/** 交给场景规划器的游戏宣传故事类型，保留全片单目标契约。 */
export type GamePromoStory = z.infer<typeof GamePromoStorySchema>;

/** 产品场景区分情境展示、产品演示、品牌收尾和行动号召。 */
export const ProductSceneKindSchema = z.enum(["situation", "product_demo", "brand", "cta"]);
/** 产品宣传场景类型。 */
export type ProductSceneKind = z.infer<typeof ProductSceneKindSchema>;

/** 产品场景通过 factIds 引用已登记事实，避免无来源的客观宣称。 */
export const ProductSceneSchema = z
  .object({
    id: PlanIdSchema,
    kind: ProductSceneKindSchema,
    /** 场景表达；涉及客观产品效果时必须由 factIds 支撑。 */
    description: z.string().min(1).max(4000),
    /** 客观宣称必须引用方案事实，事实值、来源和状态统一保存在 facts 中。 */
    factIds: z.array(PlanIdSchema).max(200).default([]),
  })
  .strict();
/** 引用已登记事实的产品宣传场景。 */
export type ProductScene = z.infer<typeof ProductSceneSchema>;

/** 产品宣传故事及品牌约束、场景和 CTA。 */
export const ProductPromoStorySchema = z
  .object({
    /** 对外使用的产品名称。 */
    productName: z.string().min(1).max(200),
    /** 品牌文字、颜色和不可更改项，例如 logo 的准确字样。 */
    brandConstraints: z.array(z.string().min(1).max(500)).max(50).default([]),
    /** 按成片顺序排列的产品场景。 */
    scenes: z.array(ProductSceneSchema).min(1).max(CREATIVE_PLAN_MAX_SCENES),
    /** 产品宣传明确要求展示的行动号召文案。 */
    cta: z.object({ text: z.string().min(1).max(500) }).strict(),
  })
  .strict();
/** 供产品场景规划和交付校验共用的故事类型。 */
export type ProductPromoStory = z.infer<typeof ProductPromoStorySchema>;

/** 三种场景故事的联合；由 CreativePlan.scenario 决定具体分支。 */
export const PlanStorySchema = z.union([
  ComicStorySchema,
  GamePromoStorySchema,
  ProductPromoStorySchema,
]);
/** 当前方案中的场景故事联合。 */
export type PlanStory = z.infer<typeof PlanStorySchema>;

// ── 时间与帧边界 ─────────────────────────────────────────────────────────────────

/** 用有理数表示帧率，例如 24000/1001，避免浮点 fps 累积漂移。 */
export const RationalFpsSchema = z
  .object({ num: PositiveIntSchema, den: PositiveIntSchema })
  .strict()
  .refine(({ num, den }) => num / den <= 1000, { message: "fps_out_of_range" });
/** 避免浮点误差的分子/分母帧率表示。 */
export type RationalFps = z.infer<typeof RationalFpsSchema>;

/**
 * 方案中的起点和时长是镜头意图，最终剪辑时间线才是权威时间。
 * 时间以整数毫秒表示；负数和小数必须拒绝，不能截断。
 */
export const ShotTimingSchema = z
  .object({
    startMs: NonNegativeIntSchema.optional(),
    durationMs: PositiveIntSchema.optional(),
  })
  .strict()
  .refine(
    ({ startMs, durationMs }) =>
      (startMs === undefined || startMs <= CREATIVE_PLAN_MAX_DURATION_MS) &&
      (durationMs === undefined || durationMs <= CREATIVE_PLAN_MAX_DURATION_MS),
    { message: "shot_timing_out_of_range" },
  );
/** 镜头在方案中的目标起点和时长，不是最终剪辑时间。 */
export type ShotTiming = z.infer<typeof ShotTimingSchema>;

/**
 * 复用、编辑和延长素材的精确边界，由整数毫秒、有理帧率和帧索引组成。
 * provider 原生单位只在 adapter 边界转换。
 */
export const MediaBoundarySchema = z
  .object({
    durationMs: PositiveIntSchema,
    fps: RationalFpsSchema,
    startFrame: NonNegativeIntSchema,
    frameCount: PositiveIntSchema,
  })
  .strict();
/** 复用、编辑或延长媒体时使用的帧精确边界。 */
export type MediaBoundary = z.infer<typeof MediaBoundarySchema>;

// ── 镜头与生成组 ─────────────────────────────────────────────────────────────────

export const ShotSchema = z
  .object({
    id: PlanIdSchema,
    /** 必须指向当前场景故事中的场景。 */
    sceneId: PlanIdSchema,
    /** 镜头要达成的叙事或表现目标，可为空表示暂未细化。 */
    goal: PlanTextSchema(2000).default(""),
    /** 画面中必须发生的动作；镜头生成不能省略这一内容。 */
    action: z.string().min(1).max(4000),
    /** 本镜头使用的对白行，只能引用 comic_drama 故事中的台词。 */
    lineIds: z.array(PlanIdSchema).max(100).default([]),
    /** 镜头前后的连续性状态，例如服装、伤势和手持道具。 */
    beforeState: PlanTextSchema(2000).optional(),
    afterState: PlanTextSchema(2000).optional(),
    /** 方案级目标时间；最终剪辑时长由成片时间线决定。 */
    timing: ShotTimingSchema.default({}),
    /** 镜头的摄影意图，不绑定具体 provider 参数。 */
    cameraIntent: PlanTextSchema(1000).default(""),
  })
  .strict();
/** 指向故事场景并携带连续性、台词和时间意图的镜头。 */
export type Shot = z.infer<typeof ShotSchema>;

/**
 * 生成组请求模型制作媒体的模式。联合保持封闭，避免一个请求伪装成多种能力的混合模式。
 */
export const GenerationModeSchema = z.enum([
  "text",
  "first",
  "last",
  "first_last",
  "reference",
  "edit",
  "extend",
  "fl2va",
  "ref2va",
]);
/** 生产接口可提交的模式类型，不包含 provider 的部署子模式。 */
export type GenerationMode = z.infer<typeof GenerationModeSchema>;

/**
 * H3 部署绑定提示：`fl2va` 将帧潜变量转换为视频和音频，`ref2va` 从图片、视频或音频参考生成。
 * 这两个值只细化部署选择，不是独立的生成模式。
 */
export const H3ModeSchema = z.enum(["fl2va", "ref2va"]);
/** H3 部署级提示，不可作为独立生成模式提交。 */
export type H3Mode = z.infer<typeof H3ModeSchema>;

// ── 视听创作方案扩展 ───────────────────────────────────────────────────────────────

/** 叙事单元的创作目标、受众和范围；作为方案扩展字段以兼容旧文档。 */
export const CreativePlanIntentSchema = z
  .object({
    /** 当前叙事单元的一句话创作目标。 */
    goal: z.string().min(1).max(2000),
    /** 目标受众描述，供镜头和表达取舍参考。 */
    audience: z.string().max(500).default(""),
    /** 叙事单元标识，例如 act_1 或 chapter_3。 */
    narrativeUnit: z.string().max(500).default(""),
  })
  .strict();
/** 绑定叙事目标、受众和单元标识的意图层。 */
export type CreativePlanIntent = z.infer<typeof CreativePlanIntentSchema>;

/** 描述单个叙事单元的镜头节奏、动作、摄影、素材、声音和目标时长。 */
export const ShotLevelSectionSchema = z
  .object({
    /** 镜头切换节奏，例如快速切换或每两秒切一次。 */
    shotRhythm: z.string().max(500).default(""),
    /** 画面中的动作和角色运动。 */
    action: z.string().max(4000).default(""),
    /** 摄影机运动意图，例如推近或摇摄。 */
    cameraMovement: z.string().max(500).default(""),
    /** 绑定到当前叙事单元的素材引用。 */
    materialReferenceIds: z.array(PlanIdSchema).max(50).default([]),
    /** 声音意图，例如画内声、环境声或参考音频用途。 */
    soundIntent: z.string().max(1000).default(""),
    /** 预计时长，单位为毫秒。 */
    expectedDurationMs: PositiveIntSchema.optional(),
  })
  .strict();
/** 单个叙事单元的镜头构想与目标时长。 */
export type ShotLevelSection = z.infer<typeof ShotLevelSectionSchema>;

/** 记录执行绑定、模式、分段边界、验收条件和预算，不替代生成快照中的实际结果。 */
export const ExecutionLevelSectionSchema = z
  .object({
    /** 模型标识或部署绑定，例如 h3.local.comfy.fl2va。 */
    modelBinding: z.string().max(200).default(""),
    /** 执行部署目标，例如 comfyui_local 或 minimax_cloud。 */
    deployment: z.string().max(200).default(""),
    /** 当前执行单元使用的生成模式。 */
    mode: GenerationModeSchema.optional(),
    /** 适用时填写 H3 部署子模式。 */
    h3Mode: H3ModeSchema.optional(),
    /** 执行分段时长边界，单位为毫秒。 */
    durationSegmentsMs: z.array(PositiveIntSchema).max(20).default([]),
    /** 本执行单元的验收条件，例如联合音画质检通过。 */
    acceptanceGate: z.string().max(500).default(""),
    /** 当前执行单元的预算或成本上限。 */
    budget: z.string().max(500).default(""),
  })
  .strict();
/** 将生产意图绑定到具体部署、分段和验收门的执行层。 */
export type ExecutionLevelSection = z.infer<typeof ExecutionLevelSectionSchema>;

/** 将若干镜头归入一次媒体生成；shotIds 是输入覆盖范围，不代表产出视频数量。 */
export const GenerationGroupSchema = z
  .object({
    id: PlanIdSchema,
    /** 单个生成分段覆盖的镜头集合，不能据此计为多个视频。 */
    shotIds: z.array(PlanIdSchema).min(1).max(CREATIVE_PLAN_MAX_SHOTS),
    mode: GenerationModeSchema,
    /** 方案目标时长，单位为毫秒；provider 实际时长记录在生成快照中。 */
    targetDurationMs: PositiveIntSchema,
    anchorIds: z.array(PlanIdSchema).max(50).default([]),
    /** edit/extend 已有素材时使用的帧精确边界。 */
    sourceMedia: MediaBoundarySchema.optional(),
    notes: PlanTextSchema(2000).default(""),
  })
  .strict()
  .refine(({ targetDurationMs }) => targetDurationMs <= CREATIVE_PLAN_MAX_DURATION_MS, {
    message: "generation_group_duration_out_of_range",
  })
  .refine(
    ({ mode, sourceMedia }) => (mode !== "edit" && mode !== "extend") || sourceMedia !== undefined,
    { message: "edit_extend_requires_source_media" },
  );
/** 生产命令接收的归一化组对象；edit/extend 模式同时携带源媒体帧边界。 */
export type GenerationGroup = z.infer<typeof GenerationGroupSchema>;

// ── 交付物 ────────────────────────────────────────────────────────────────────

/** 交付物的用途类别；attachment 不参与主片必需项判断。 */
export const DeliverableKindSchema = z.enum(["main", "episode", "variant", "attachment"]);
/** 供交付验收区分主片、分集、变体与附件的联合类型。 */
export type DeliverableKind = z.infer<typeof DeliverableKindSchema>;

/** 成片需要包含的声音和字幕要素，默认均不要求。 */
export const DeliverableAudioSpecSchema = z
  .object({
    dialogue: z.boolean().default(false),
    narration: z.boolean().default(false),
    music: z.boolean().default(false),
    sfx: z.boolean().default(false),
    subtitles: z.boolean().default(false),
  })
  .strict();
/** 交付规格中的声音要素类型，消费者可按字段决定各自验收项。 */
export type DeliverableAudioSpec = z.infer<typeof DeliverableAudioSpecSchema>;

/** 单个交付物的画幅、素材覆盖范围和必需性契约。 */
export const DeliverableSpecSchema = z
  .object({
    id: PlanIdSchema,
    kind: DeliverableKindSchema,
    /** 分集交付物对应的正整数集数。 */
    episode: PositiveIntSchema.optional(),
    /** 衍生版本名称，例如 hook_b、vertical 或语言标识。 */
    variant: z.string().min(1).max(100).optional(),
    order: NonNegativeIntSchema,
    requiredShotIds: z.array(PlanIdSchema).max(CREATIVE_PLAN_MAX_SHOTS).default([]),
    /** 该交付物必须包含的确定性叠加层，例如 cta_overlay。 */
    requiredLayers: z.array(z.string().min(1).max(100)).max(50).default([]),
    audio: DeliverableAudioSpecSchema.default({}),
    spec: z
      .object({
        widthPx: PositiveIntSchema,
        heightPx: PositiveIntSchema,
        fps: RationalFpsSchema.optional(),
        container: z.enum(["mp4", "mov", "webm", "gif"]).default("mp4"),
      })
      .strict(),
    /** 附件不能设为必需项，以免阻塞主片验收。 */
    required: z.boolean().default(true),
  })
  .strict()
  .superRefine((deliverable, ctx) => {
    if (deliverable.kind === "attachment" && deliverable.required) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["required"],
        message: "attachment_must_not_be_required",
      });
    }
  });
/** 提供给交付验收层的单个交付项类型。 */
export type DeliverableSpec = z.infer<typeof DeliverableSpecSchema>;

// ── 完整创作方案 ─────────────────────────────────────────────────────────────────

/** 三类场景共用的方案字段；revision 是提交时比较并递增的 CAS 版本。 */
const CreativePlanBaseSchema = z
  .object({
    format: CreativePlanFormatSchema,
    schemaVersion: CreativePlanSchemaVersionSchema,
    /** 所属项目；持久化层另行验证当前用户对项目的归属。 */
    projectId: PlanIdSchema,
    /** 此方案在项目内的稳定标识。 */
    planId: PlanIdSchema,
    /** 每次成功提交递增的 CAS 修订号，防止覆盖基于旧版本的编辑。 */
    revision: NonNegativeIntSchema,
    brief: PlanBriefSchema,
    /** 支撑场景宣称或制作选择的事实登记表。 */
    facts: z.array(FactSchema).max(CREATIVE_PLAN_MAX_FACTS).default([]),
    /** 绑定资产版本的稳定参考表，不在方案中内嵌媒体。 */
    anchors: z.array(AnchorRefSchema).max(CREATIVE_PLAN_MAX_ANCHORS).default([]),
    /** 可被场景引用并分配到生成组的镜头。 */
    shots: z.array(ShotSchema).max(CREATIVE_PLAN_MAX_SHOTS).default([]),
    /** 将镜头分组为生成请求的执行单元。 */
    groups: z.array(GenerationGroupSchema).max(CREATIVE_PLAN_MAX_GROUPS).default([]),
    /** 交付验收范围；未列入 requiredShotIds 的镜头不自动成为交付要求。 */
    deliverables: z.array(DeliverableSpecSchema).max(CREATIVE_PLAN_MAX_DELIVERABLES).default([]),
    // 新方案扩展保持可选，使既有 shooting_plan 文档仍可读取。
    /** 创作目标、受众和叙事单元。 */
    intent: CreativePlanIntentSchema.optional(),
    /** 每个叙事单元的镜头意图。 */
    shotLevel: z.array(ShotLevelSectionSchema).max(1000).optional(),
    /** 每个生成单元的执行绑定。 */
    executionLevel: z.array(ExecutionLevelSectionSchema).max(1000).optional(),
    /** 读取历史方案类型时使用的兼容别名。 */
    planKind: z.enum(CREATIVE_PLAN_READ_ALIASES).optional(),
  })
  .strict();

/** 根据 scenario 解析对应 story 分支，并拒绝混合场景字段。 */
export const CreativePlanSchema = z.discriminatedUnion("scenario", [
  CreativePlanBaseSchema.extend({ scenario: z.literal("comic_drama"), story: ComicStorySchema }),
  CreativePlanBaseSchema.extend({ scenario: z.literal("game_promo"), story: GamePromoStorySchema }),
  CreativePlanBaseSchema.extend({
    scenario: z.literal("ad_series"),
    story: ProductPromoStorySchema,
  }),
]);
/** 由三种场景分支组成的静态类型；运行时引用完整性仍需调用 validator 检查。 */
export type CreativePlan = z.infer<typeof CreativePlanSchema>;

// ── 方案补丁 ───────────────────────────────────────────────────────────────────

/** 限制单次 upsert/remove 的元素个数，拒绝空操作和超大批量修改。 */
const UpsertLimit = <T extends z.ZodTypeAny>(schema: T, max: number) =>
  z.array(schema).min(1).max(max);

/** 可原子预览或提交的方案区块操作集合。 */
export const PlanPatchOpSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("set_brief"), brief: PlanBriefSchema }).strict(),
  z.object({ op: z.literal("set_story"), story: PlanStorySchema }).strict(),
  z
    .object({
      op: z.literal("upsert_facts"),
      facts: UpsertLimit(FactSchema, CREATIVE_PLAN_MAX_FACTS),
    })
    .strict(),
  z
    .object({
      op: z.literal("remove_facts"),
      ids: UpsertLimit(PlanIdSchema, CREATIVE_PLAN_MAX_FACTS),
    })
    .strict(),
  z
    .object({
      op: z.literal("upsert_anchors"),
      anchors: UpsertLimit(AnchorRefSchema, CREATIVE_PLAN_MAX_ANCHORS),
    })
    .strict(),
  z
    .object({
      op: z.literal("remove_anchors"),
      ids: UpsertLimit(PlanIdSchema, CREATIVE_PLAN_MAX_ANCHORS),
    })
    .strict(),
  z
    .object({
      op: z.literal("upsert_shots"),
      shots: UpsertLimit(ShotSchema, CREATIVE_PLAN_MAX_SHOTS),
    })
    .strict(),
  z
    .object({
      op: z.literal("remove_shots"),
      ids: UpsertLimit(PlanIdSchema, CREATIVE_PLAN_MAX_SHOTS),
    })
    .strict(),
  z
    .object({
      op: z.literal("upsert_groups"),
      groups: UpsertLimit(GenerationGroupSchema, CREATIVE_PLAN_MAX_GROUPS),
    })
    .strict(),
  z
    .object({
      op: z.literal("remove_groups"),
      ids: UpsertLimit(PlanIdSchema, CREATIVE_PLAN_MAX_GROUPS),
    })
    .strict(),
  z
    .object({
      op: z.literal("upsert_deliverables"),
      deliverables: UpsertLimit(DeliverableSpecSchema, CREATIVE_PLAN_MAX_DELIVERABLES),
    })
    .strict(),
  z
    .object({
      op: z.literal("remove_deliverables"),
      ids: UpsertLimit(PlanIdSchema, CREATIVE_PLAN_MAX_DELIVERABLES),
    })
    .strict(),
]);
/** 补丁应用器按 op 分支消费的区块操作联合。 */
export type PlanPatchOp = z.infer<typeof PlanPatchOpSchema>;

/**
 * 一次拟议的方案修订。提交仅在当前 revision 等于 `baseRevision` 时生效；
 * 预览和影响 ID 计算保持纯函数，便于先估算或审批而不修改持久化状态。
 */
export const PlanPatchSchema = z
  .object({
    patchId: PlanIdSchema,
    planId: PlanIdSchema,
    baseRevision: NonNegativeIntSchema,
    summary: z.string().min(1).max(2000),
    ops: z.array(PlanPatchOpSchema).min(1).max(CREATIVE_PLAN_MAX_PATCH_OPS),
  })
  .strict();
/** 带 CAS 前置版本和一组区块操作的方案补丁。 */
export type PlanPatch = z.infer<typeof PlanPatchSchema>;

/** 确定性列出补丁涉及的区块与 ID，作为变更预览和审批的依据。 */
export function planPatchAffectedIds(patch: PlanPatch): {
  brief: boolean;
  story: boolean;
  facts: string[];
  anchors: string[];
  shots: string[];
  groups: string[];
  deliverables: string[];
} {
  const acc = {
    brief: false,
    story: false,
    facts: [] as string[],
    anchors: [] as string[],
    shots: [] as string[],
    groups: [] as string[],
    deliverables: [] as string[],
  };
  for (const op of patch.ops) {
    switch (op.op) {
      case "set_brief":
        acc.brief = true;
        break;
      case "set_story":
        acc.story = true;
        break;
      case "upsert_facts":
        acc.facts.push(...op.facts.map((f) => f.id));
        break;
      case "remove_facts":
        acc.facts.push(...op.ids);
        break;
      case "upsert_anchors":
        acc.anchors.push(...op.anchors.map((a) => a.id));
        break;
      case "remove_anchors":
        acc.anchors.push(...op.ids);
        break;
      case "upsert_shots":
        acc.shots.push(...op.shots.map((s) => s.id));
        break;
      case "remove_shots":
        acc.shots.push(...op.ids);
        break;
      case "upsert_groups":
        acc.groups.push(...op.groups.map((g) => g.id));
        break;
      case "remove_groups":
        acc.groups.push(...op.ids);
        break;
      case "upsert_deliverables":
        acc.deliverables.push(...op.deliverables.map((d) => d.id));
        break;
      case "remove_deliverables":
        acc.deliverables.push(...op.ids);
        break;
    }
  }
  return acc;
}

// ── 方案校验 ───────────────────────────────────────────────────────────────────

interface ZodIssueLike {
  code?: string;
  path?: (string | number)[];
  message?: string;
}

/** 把结构问题归类为版本不支持、越界或一般输入错误。 */
function classifyPlanIssues(issues: ZodIssueLike[]): ProductionErrorCode {
  const touchesVersion = issues.some((issue) => {
    const path = issue.path ?? [];
    return path[0] === "format" || path[0] === "schemaVersion";
  });
  if (touchesVersion) return "unsupported_version";
  if (issues.some((issue) => issue.code === "too_small" || issue.code === "too_big")) {
    return "out_of_range";
  }
  return "invalid_input";
}

/** 从场景故事联合中收集所有分支的场景 ID。 */
function storySceneIds(story: PlanStory): string[] {
  if ("scenes" in story) return story.scenes.map((scene) => scene.id);
  return [];
}

/** 收集漫画分支的对白 ID；其他场景没有可引用的台词行。 */
function storyLineIds(story: PlanStory): string[] {
  if ("scenes" in story) {
    return story.scenes.flatMap((scene) => ("lines" in scene ? scene.lines.map((l) => l.id) : []));
  }
  return [];
}

/** 返回重复 ID 的去重列表，便于一次报告冲突值。 */
function findDuplicates(ids: string[]): string[] {
  const seen = new Set<string>();
  const dupes = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) dupes.add(id);
    seen.add(id);
  }
  return [...dupes];
}

/** 从引用列表中筛出目标集合不存在的 ID。 */
function checkMissing(references: string[], known: Set<string>): string[] {
  return references.filter((id) => !known.has(id));
}

/**
 * 校验序列化方案的严格结构和方案内引用完整性。
 * 此函数保持纯校验；持久化、资产存在性与归属由命令层负责。
 */
export function validateCreativePlan(input: unknown): ProductionResult<CreativePlan> {
  const parsed = CreativePlanSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues as ZodIssueLike[];
    return productionError(classifyPlanIssues(issues), "creative plan schema validation failed", {
      details: {
        issues: issues.slice(0, 20).map((issue) => ({
          code: issue.code,
          path: issue.path,
          message: issue.message,
        })),
      },
    });
  }
  const plan = parsed.data;

  const duplicateShotIds = findDuplicates(plan.shots.map((shot) => shot.id));
  if (duplicateShotIds.length > 0) {
    return productionError("invalid_input", "duplicate shot ids", {
      details: { duplicateShotIds },
    });
  }
  const duplicateGroupIds = findDuplicates(plan.groups.map((group) => group.id));
  if (duplicateGroupIds.length > 0) {
    return productionError("invalid_input", "duplicate generation group ids", {
      details: { duplicateGroupIds },
    });
  }
  const duplicateDeliverableIds = findDuplicates(plan.deliverables.map((d) => d.id));
  if (duplicateDeliverableIds.length > 0) {
    return productionError("invalid_input", "duplicate deliverable ids", {
      details: { duplicateDeliverableIds },
    });
  }
  const duplicateFactIds = findDuplicates(plan.facts.map((fact) => fact.id));
  if (duplicateFactIds.length > 0) {
    return productionError("invalid_input", "duplicate fact ids", {
      details: { duplicateFactIds },
    });
  }
  const duplicateAnchorIds = findDuplicates(plan.anchors.map((anchor) => anchor.id));
  if (duplicateAnchorIds.length > 0) {
    return productionError("invalid_input", "duplicate anchor ids", {
      details: { duplicateAnchorIds },
    });
  }

  const sceneIds = new Set(storySceneIds(plan.story));
  const lineIds = new Set(storyLineIds(plan.story));
  const shotIds = new Set(plan.shots.map((shot) => shot.id));
  const anchorIds = new Set(plan.anchors.map((anchor) => anchor.id));
  const factIds = new Set(plan.facts.map((fact) => fact.id));

  const missingScenes = checkMissing(
    plan.shots.map((shot) => shot.sceneId),
    sceneIds,
  );
  if (missingScenes.length > 0) {
    return productionError("reference_unavailable", "shots reference unknown scenes", {
      details: { missingSceneIds: [...new Set(missingScenes)] },
    });
  }
  const missingLines = checkMissing(
    plan.shots.flatMap((shot) => shot.lineIds),
    lineIds,
  );
  if (missingLines.length > 0) {
    return productionError("reference_unavailable", "shots reference unknown lines", {
      details: { missingLineIds: [...new Set(missingLines)] },
    });
  }
  const missingGroupShots = checkMissing(
    plan.groups.flatMap((group) => group.shotIds),
    shotIds,
  );
  if (missingGroupShots.length > 0) {
    return productionError("reference_unavailable", "groups reference unknown shots", {
      details: { missingShotIds: [...new Set(missingGroupShots)] },
    });
  }
  const missingGroupAnchors = checkMissing(
    plan.groups.flatMap((group) => group.anchorIds),
    anchorIds,
  );
  if (missingGroupAnchors.length > 0) {
    return productionError("reference_unavailable", "groups reference unknown anchors", {
      details: { missingAnchorIds: [...new Set(missingGroupAnchors)] },
    });
  }
  const missingDeliverableShots = checkMissing(
    plan.deliverables.flatMap((deliverable) => deliverable.requiredShotIds),
    shotIds,
  );
  if (missingDeliverableShots.length > 0) {
    return productionError("reference_unavailable", "deliverables reference unknown shots", {
      details: { missingShotIds: [...new Set(missingDeliverableShots)] },
    });
  }
  if (plan.scenario === "ad_series") {
    const missingFacts = checkMissing(
      plan.story.scenes.flatMap((scene) => scene.factIds),
      factIds,
    );
    if (missingFacts.length > 0) {
      return productionError("reference_unavailable", "product scenes reference unknown facts", {
        details: { missingFactIds: [...new Set(missingFacts)] },
      });
    }
  }

  return productionOk(plan);
}

// ── PlanSlice 与 MaterialManifest ───────────────────────────────────────────
// 分别定义在 productionServices.ts 与 productionMedia.ts，不从此处导出以避免循环依赖。
//
// PlanSlice 引用方案中的一个叙事单元，作为一次生成操作的输入切片。
// MaterialManifest 按语义角色和内容哈希登记图片、视频、音频或文本素材。
//
// 新方案以 PlanSlice 作为操作图节点的工作单元；旧 shooting_plan 仍由基础方案字段读取。
//
// 消费方从 @markartland/shared 或各自定义模块导入这两个类型。

/** 校验补丁结构和非空操作列表；CAS 与针对具体方案的适用性由命令层判断。 */
export function validatePlanPatch(input: unknown): ProductionResult<PlanPatch> {
  const parsed = PlanPatchSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues as ZodIssueLike[];
    return productionError(classifyPlanIssues(issues), "plan patch schema validation failed", {
      details: {
        issues: issues.slice(0, 20).map((issue) => ({
          code: issue.code,
          path: issue.path,
          message: issue.message,
        })),
      },
    });
  }
  return productionOk(parsed.data);
}
