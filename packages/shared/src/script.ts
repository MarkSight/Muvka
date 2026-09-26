/**
 * 剧本工作区、分集正文与游戏推广方案的共享数据契约（zod 校验 + 推导类型）。
 *
 * 数据通道：页面与 Agent 工具写这些形状 → 服务端 owner（`creativeDocumentTasks`、`scriptWorkspace`、
 * `promoBatch*`）落库 → 生成侧读 `structured`、`videoDesc` 等派生字段。
 *
 * 不变量：被 `apps/web/src/lib/server/promoLiteralBoundaries.test.ts` 按源码文本扫描：
 * 中文显示文案不得参与字符串相等判断，且 `PROMO_CLIP_PLAN_MIN_COUNT`/`PROMO_CLIP_PLAN_MAX_COUNT`
 * 必须以命名常量存在（路由与任务创建共用这一对边界）。
 *
 * 时间字段一律是 Unix 毫秒（`now()`）。
 */
import { z } from "zod";
import {
  CameraMovement,
  GenerationState,
  ProductionWorkspaceKind,
  ScriptWorkspaceKind,
  ShotSize,
} from "./enums.js";
import { PromoPurposeSchema, getPromoPurposePolicy } from "./project.js";

/** 生成分镜计划允许提交的最少片段数，路由与任务创建共用此边界。 */
export const PROMO_CLIP_PLAN_MIN_COUNT = 1;
/** 生成分镜计划允许提交的最多片段数，路由与任务创建共用此边界。 */
export const PROMO_CLIP_PLAN_MAX_COUNT = 50;

/**
 * 项目级剧本规划文档，覆盖故事骨架、改编策略和片段计划。`content` 是用户与 Agent 共编的正文；`structured` 保存下游读取的提取结果。
 */
export const ScriptWorkspaceSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  kind: ScriptWorkspaceKind,
  /** 工作区正文（Markdown），用户与 Agent 共编的事实来源。 */
  content: z.string().default(""),
  /** 从正文提取出的结构化结果；与 `content` 不同步，由提取方重写。 */
  structured: z.record(z.unknown()).default({}),
  /** 修订号，写入时递增；调用方拿它做乐观并发比对。 */
  version: z.number().int().nonnegative().default(0),
  /** 最近更新时间，Unix 毫秒。 */
  updatedAt: z.number(),
});
/** 规划文档仍保留自由正文和开放结构字段，以兼容旧版工作区。 */
export type ScriptWorkspace = z.infer<typeof ScriptWorkspaceSchema>;

/**
 * 一个项目可包含多条分集剧本。剧本内容技能产出的 `<scriptItem>` 会写入对应分集行；正文保存完整 Markdown，`extractState` 单独跟踪后续素材提取。
 */
export const ScriptEpisodeSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  /** 展示与排序用的集数；关联记录必须使用 `id`，不能依赖此编号。 */
  episode: z.number().int().positive().default(1),
  /** 展示名；可为空，标题回退由写入方决定。 */
  name: z.string().default(""),
  /** 分集正文（完整 Markdown），剧本内容技能写入的目标字段。 */
  content: z.string().default(""),
  /** 正文的提取结果；与 `content` 不同步，由提取方重写。 */
  structured: z.record(z.unknown()).default({}),
  /** 素材提取状态；与正文写入状态无关。 */
  extractState: GenerationState.default("idle"),
  /** 提取失败原因；null 表示没有失败记录（不代表提取成功）。 */
  errorReason: z.string().nullable().default(null),
  /** 修订号，写入时递增；调用方拿它做乐观并发比对。 */
  version: z.number().int().nonnegative().default(0),
  /** 创建时间，Unix 毫秒。 */
  createdAt: z.number(),
  /** 最近更新时间，Unix 毫秒。 */
  updatedAt: z.number(),
});
/** 分集身份由 ID 决定，集数只是可调整的展示序号。 */
export type ScriptEpisode = z.infer<typeof ScriptEpisodeSchema>;

/**
 * 单集下的一份制作阶段文档；同一项目、分集和文档类型只能有一份。
 */
export const EpisodeProductionWorkspaceSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  scriptEpisodeId: z.string(),
  kind: ProductionWorkspaceKind,
  /** 制作阶段文档正文（Markdown）。 */
  content: z.string().default(""),
  /** 从正文提取出的结构化结果；与 `content` 不同步。 */
  structured: z.record(z.unknown()).default({}),
  /** 修订号，写入时递增；调用方拿它做乐观并发比对。 */
  version: z.number().int().nonnegative().default(0),
  /** 最近更新时间，Unix 毫秒。 */
  updatedAt: z.number(),
});
/** 与剧本规划工作区分开存储，按 `scriptEpisodeId` 归属具体分集。 */
export type EpisodeProductionWorkspace = z.infer<typeof EpisodeProductionWorkspaceSchema>;

/** 分集与资产的显式使用关系，替代资产上的反向 JSON ID 列表。 */
export const ScriptEpisodeAssetSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  scriptEpisodeId: z.string(),
  assetId: z.string(),
  /** 资产 ID 属于基础资产还是派生资产。 */
  assetKind: z.enum(["asset", "derived_asset"]).default("asset"),
  /** 建关系的时间，Unix 毫秒。 */
  createdAt: z.number(),
});
/** 每条关系记录一个资产在分集中的使用，不在资产本体内挑选归属项目。 */
export type ScriptEpisodeAsset = z.infer<typeof ScriptEpisodeAssetSchema>;

/** 项目角色档案，集中保存跨分集复用的人物设定。 */
export const CharacterBioSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string(),
  gender: z.string().default(""),
  age: z.string().default(""),
  identity: z.string().default(""),
  personality: z.string().default(""),
  appearance: z.string().default(""),
  arc: z.string().default(""),
  speechStyle: z.string().default(""),
  bio: z.string().default(""),
});
/** 角色档案在项目内复用，不与某一分集正文绑定。 */
export type CharacterBio = z.infer<typeof CharacterBioSchema>;

/** 项目级世界观条目；category 允许按项目自定义分类。 */
export const WorldbuildingSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  title: z.string(),
  category: z.string().default("general"),
  content: z.string(),
  updatedAt: z.number(),
});
/** 按项目保存、不绑定分集的世界观条目；`updatedAt` 为 Unix 毫秒。 */
export type Worldbuilding = z.infer<typeof WorldbuildingSchema>;

/** 游戏推广使用的世界观摘要；必填事实不能留空，列表型背景可为空。 */
export const GamePromoWorldBibleSchema = z
  .object({
    worldPremise: z.string().min(1),
    /** 阵营/势力名列表。 */
    factions: z.array(z.string().min(1)).default([]),
    /** 语气关键词，用于约束文案口吻。 */
    toneKeywords: z.array(z.string().min(1)).default([]),
    /** 视觉锚点，生成提示词正向引用（`promptGeneration` 读取）。 */
    visualAnchors: z.array(z.string().min(1)).default([]),
    /** 应避免出现的元素；生成侧当前不读取该字段。 */
    forbidden: z.array(z.string().min(1)).default([]),
    /** 必须保留的标志性桥段/瞬间。 */
    signatureMoments: z.array(z.string().min(1)).default([]),
  })
  .strict();
/** 游戏推广生成时使用的背景事实与视觉锚点。 */
export type GamePromoWorldBible = z.infer<typeof GamePromoWorldBibleSchema>;

/** 推广画幅取值；比 `ClipBrief` 与 `LoopRecipe` 多出 1:1/4:3/3:4，供策略层声明。 */
const GamePromoAspectSchema = z.enum(["16:9", "9:16", "1:1", "4:3", "3:4"]);

/** 游戏推广计划的受众、渠道、时长、画幅、叙事和静音策略。 */
export const GamePromoStrategySchema = z
  .object({
    audience: z.string().min(1),
    platforms: z.array(z.string().min(1)).default([]),
    /**
     * 时长档位；数字按秒计，默认 15/30/45/60 秒，字符串用于具名档位。
     * 档位值只作为变体轴与归因标签透传，生成侧不按它换算真实时长。
     */
    durationTiers: z
      .array(z.union([z.number().int().positive(), z.string().min(1)]))
      .default([15, 30, 45, 60]),
    /** 策略层允许的画幅集合；至少一项。 */
    aspectSet: z.array(GamePromoAspectSchema).min(1).default(["16:9", "9:16"]),
    narrativeStyles: z.array(z.string().min(1)).default([]),
    hookTypes: z.array(z.string().min(1)).default([]),
    /** CTA 规则的自由结构，键由策略自定义。 */
    ctaRules: z.record(z.unknown()).default({}),
    /** 静音策略标识；默认 `readable`（静音可读）。 */
    mutePolicy: z.string().min(1).default("readable"),
  })
  .strict();
/** 旧策略经 `normalizeGamePromoStrategy` 补齐画幅后的类型。 */
export type GamePromoStrategy = z.infer<typeof GamePromoStrategySchema>;

/** 兼容缺少画幅配置的旧策略；显式 aspectSet 原样保留。 */
export function normalizeGamePromoStrategy(
  value: unknown,
  projectVideoRatio: string,
): GamePromoStrategy {
  const parsed = GamePromoStrategySchema.parse(value);
  const hasAspectSet =
    value !== null && typeof value === "object" && Object.hasOwn(value, "aspectSet");
  if (hasAspectSet) return parsed;
  const fallback = GamePromoAspectSchema.safeParse(projectVideoRatio);
  const configuredDefaultAspect = parsed.aspectSet[0];
  if (!configuredDefaultAspect) {
    // schema 默认值应提供画幅；缺失时拒绝生成，避免保存空配置。
    throw new Error("game promo strategy default aspectSet is empty");
  }
  return {
    ...parsed,
    aspectSet: [fallback.success ? fallback.data : configuredDefaultAspect],
  };
}

/** 单个推广片段的规划输入；目的类型决定玩法证明素材的必填规则。 */
export const ClipBriefSchema = z
  .object({
    id: z.string().min(1),
    title: z.string().min(1),
    /** 叙事风格 id，取自项目配置的风格包。 */
    narrativeStyleId: z.string().min(1),
    /** 场景风格 id，取自项目配置的风格包。 */
    sceneStyleId: z.string().min(1),
    /** 开场钩子类型 id。 */
    hookType: z.string().min(1),
    /** 片段时长，单位秒。 */
    durationSec: z.number().int().positive(),
    /** 本片段要覆盖的画幅，至少一项。 */
    aspects: z.array(GamePromoAspectSchema).min(1),
    castAssetIds: z.array(z.string().min(1)).default([]),
    sceneAssetIds: z.array(z.string().min(1)).default([]),
    newSettingNote: z.string().default(""),
    cta: z.string().min(1),
    /** 片段状态：`draft` 或 `committed`；当前仓库内没有读取该字段的代码。 */
    status: z.enum(["draft", "committed"]).default("draft"),
    /** 绑定的分集 ID；缺省表示未绑定分集。 */
    scriptEpisodeId: z.string().min(1).optional(),
    /** 创作用途；决定玩法证明是必填还是可豁免（{@link getPromoPurposePolicy}）。 */
    purpose: PromoPurposeSchema.optional(),
    gameplayProofAssetId: z.string().min(1).optional(),
    /** 玩法证明在片段中的出现时间，单位秒。 */
    gameplayProofAtSec: z.number().finite().nonnegative().optional(),
    /** 证明素材来源：`imported` 为用户真机素材，`synthesized` 为生成画面（D-161）。 */
    gameplayProofProvenance: z.enum(["imported", "synthesized"]).optional(),
    /** 不需要玩法证明的用途必须写明豁免理由。 */
    gameplayProofExemptionReason: z.string().trim().min(1).optional(),
    /** 所属批次；刻意不进入任务去重等价载荷，同一片段跨批次共用一个任务行（`createPromoClipTask`）。 */
    batchId: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((brief, ctx) => {
    // 用途决定玩法证明的必填与豁免：要求证明的用途必须有 assetId；
    // 不要求证明的用途也要么给证明、要么写明豁免理由。
    const purpose = brief.purpose;
    const hasProof = Boolean(brief.gameplayProofAssetId);

    if (purpose) {
      const { gameplayProofRequired } = getPromoPurposePolicy(purpose);
      if (gameplayProofRequired && !hasProof) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["gameplayProofAssetId"],
          message: "gameplay_proof_required",
        });
      } else if (!gameplayProofRequired && !hasProof && !brief.gameplayProofExemptionReason) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["gameplayProofExemptionReason"],
          message: "gameplay_proof_exemption_reason_required",
        });
      }
    }

    if (hasProof && brief.gameplayProofAtSec === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["gameplayProofAtSec"],
        message: "gameplay_proof_timing_required",
      });
    }
    // 设计 D-102 要求片段前 5 秒内出现真实玩法/卡面/UI 画面，配置上以 3 秒为硬上限
    // （`docs/designs/2026-08-06-游戏宣发视频制作流程设计.md`）。
    if (brief.gameplayProofAtSec !== undefined && brief.gameplayProofAtSec > 3) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["gameplayProofAtSec"],
        message: "gameplay_proof_too_late",
      });
    }
    if (hasProof && brief.gameplayProofProvenance === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["gameplayProofProvenance"],
        message: "gameplay_proof_provenance_required",
      });
    }
    // 官方预告里合成画面不得充当玩法证明（D-162：`official_trailer` 只接受 imported）。
    if (purpose === "official_trailer" && brief.gameplayProofProvenance === "synthesized") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["gameplayProofProvenance"],
        message: "synthesized_proof_not_allowed",
      });
    }
  });
/** 单个待制作或已提交的推广片段及其素材证明来源。 */
export type ClipBrief = z.infer<typeof ClipBriefSchema>;

/** 剧集规划摘要；`durationSec` 是整集预计时长，单位秒。 */
export const EpisodeOutlineSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  /** 集数；与分集行是两套记录，不保证对齐。 */
  episode: z.number().int().positive(),
  title: z.string().default(""),
  summary: z.string().default(""),
  hook: z.string().default(""),
  /** 是否为付费点所在集。 */
  paywallPoint: z.boolean().default(false),
  /** 覆盖的章节事件 ID 列表，指向 `chapter_events`。 */
  coveredEventIds: z.array(z.string()).default([]),
  durationSec: z.number().int().nonnegative().default(0),
});
/** 供后续剧本、分镜流程引用的单集规划摘要。 */
export type EpisodeOutline = z.infer<typeof EpisodeOutlineSchema>;

/** 批量片段变体一次选择的变化轴。 */
export const LoopRecipeVariantAxisSchema = z.enum(["hook", "style", "cast", "cta", "duration"]);
/** 可在一批片段之间轮换的创作维度。 */
export type LoopRecipeVariantAxis = z.infer<typeof LoopRecipeVariantAxisSchema>;

/** 批量出镜配置；lead 与 support 数量之和必须等于 total。 */
export const LoopRecipeCastingSchema = z
  .object({
    total: z.number().int().positive(),
    leadCount: z.number().int().positive(),
    supportCount: z.number().int().nonnegative(),
    /** 候选角色资产 ID 池；为空表示不限定。 */
    pool: z.array(z.string().min(1)).default([]),
    /** 池内角色的轮换方式；顺序轮换是默认且可复现的选择。 */
    rotation: z.enum(["round_robin", "random", "weighted"]).default("round_robin"),
    /** 随机/加权轮换的种子；默认 `default`，同一种子可复现同一批选择。 */
    seed: z.string().min(1).default("default"),
    /** 最近 N 次出镜内禁止重复；0 表示不额外限制。 */
    noRepeatWithinN: z.number().int().nonnegative().default(0),
  })
  .superRefine((casting, ctx) => {
    if (casting.leadCount + casting.supportCount !== casting.total) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["total"],
        message: "casting.total must equal leadCount + supportCount",
      });
    }
  });
/** 一批片段的角色数量、候选池和轮换约束。 */
export type LoopRecipeCasting = z.infer<typeof LoopRecipeCastingSchema>;

const LoopRecipeAudioSchema = z
  .object({
    source: z.literal("ltx_sync").default("ltx_sync"),
    narration: z.boolean().default(false),
    music: z.literal(false).default(false),
  })
  .catchall(z.unknown());

const LoopRecipeOverlaySchema = z
  .object({
    subtitles: z.boolean().default(true),
    gameName: z.boolean().default(true),
    cta: z.boolean().default(true),
  })
  .catchall(z.unknown());

/** 一批循环生成使用的冻结项目配置，提交后作为本批次执行依据。 */
export const LoopRecipeSchema = z.object({
  name: z.string().min(1),
  /** 创作用途；默认 ua_creative（买量素材）。 */
  purpose: PromoPurposeSchema.default("ua_creative"),
  narrativeStyleIds: z.array(z.string().min(1)).default([]),
  sceneStyleIds: z.array(z.string().min(1)).default([]),
  /** 输出格式标识列表；schema 不限制取值。 */
  formats: z.array(z.string().min(1)).default([]),
  casting: LoopRecipeCastingSchema,
  /** 片段时长档位；数字按秒计，字符串用于具名档位。 */
  durationTiers: z
    .array(z.union([z.string().min(1), z.number().positive()]))
    .default([15, 30, 45, 60]),
  aspects: z
    .array(z.enum(["16:9", "9:16", "1:1", "4:3", "3:4"]))
    .min(1)
    .default(["16:9", "9:16"]),
  locales: z
    .array(z.enum(["zh", "en"]))
    .min(1)
    .default(["zh", "en"]),
  /**
   * 配方层的片段数，上限 200；当前只用于交付数量估算
   * （`promoBatchValidation` 的 `count × aspects × locales`），
   * 实际入队条数以请求的生成数为准（路由限制 1..50，与 `PROMO_CLIP_PLAN_*` 一致）。
   */
  count: z.number().int().min(1).max(200),
  variantAxis: LoopRecipeVariantAxisSchema.default("hook"),
  /** 每个片段方案展开的变体数。 */
  variantsPerClip: z.number().int().positive().default(1),
  /** 玩法证明的批次级要求与素材池。 */
  gameplayProof: z
    .object({
      required: z.boolean().default(true),
      poolAssetIds: z.array(z.string().min(1)).default([]),
    })
    .default({}),
  audio: LoopRecipeAudioSchema.default({}),
  overlay: LoopRecipeOverlaySchema.default({}),
  /** 引擎档位标识，默认 `preview`；批量接口以 `modelTier` 接收并冻结进批次参数，当前没有读取它的生成代码。 */
  engineTier: z.string().min(1).default("preview"),
  /** 单个生成项允许的最大重试次数。 */
  maxRetries: z.number().int().nonnegative().default(2),
  /** 同时执行的生成项数量；默认串行，避免意外放大并发。 */
  concurrency: z.number().int().positive().default(1),
});
/** 可复现的一批游戏推广片段及其角色、格式和执行限制。 */
export type LoopRecipe = z.infer<typeof LoopRecipeSchema>;

/** 生成流水线写入每份交付物的固定归因字段。 */
export const CreativeTagsSchema = z
  .object({
    purpose: PromoPurposeSchema,
    hookType: z.string().min(1),
    hookVariantId: z.string().min(1),
    narrativeStyleId: z.string().min(1),
    sceneStyleId: z.string().min(1),
    /** 出镜角色在片段中的角色位（如 lead/support）。 */
    castRoles: z.array(z.string().min(1)).min(1),
    durationTier: z.union([z.string().min(1), z.number().positive()]),
    aspect: z.enum(["16:9", "9:16", "1:1", "4:3", "3:4"]),
    /** 玩法证明的画面类型；`synth` 表示生成画面。 */
    gameplayProofKind: z.enum(["clip", "card", "ui", "synth"]),
    /** 证明素材来源；与 `gameplayProofKind` 组合用于投放归因（D-164）。 */
    gameplayProofProvenance: z.enum(["imported", "synthesized"]),
    ctaVariant: z.string().min(1),
    audioTone: z.string().min(1),
    engine: z.string().min(1),
    seed: z.string().min(1),
  })
  .strict();
/** 用于追溯片段采用的创作目的、素材来源、引擎和 seed。 */
export type CreativeTags = z.infer<typeof CreativeTagsSchema>;

/** 游戏推广片段中可单独拍摄的一条镜头描述。 */
export const PromoClipShotSchema = z.object({
  shotSize: ShotSize,
  cameraMovement: CameraMovement,
  character: z.string().min(1),
  scene: z.string().min(1),
  action: z.string().min(1),
  soundEffect: z.string().min(1),
});
/** 镜头尺寸、运镜和声画动作构成一条拍摄指令。 */
export type PromoClipShot = z.infer<typeof PromoClipShotSchema>;

/** 开场钩子镜头及其呈现方式。 */
export const PromoClipHookSchema = z.object({
  shot: PromoClipShotSchema,
  form: z.enum(["movement_first", "unexpected_visual", "tight_subject"]),
});
/** 钩子由一条镜头和一种钩子形式组成。 */
export type PromoClipHook = z.infer<typeof PromoClipHookSchema>;

/** 单个钩子变体；必须标记为独立方案，避免被误当作同一镜头的改写。 */
export const PromoClipHookVariantSchema = z.object({
  id: z.string().min(1),
  summary: z.string().min(1),
  independent: z.literal(true),
});
/** 可单独评估的钩子方案摘要。 */
export type PromoClipHookVariant = z.infer<typeof PromoClipHookVariantSchema>;

/** 一条玩法证明镜头及其来源资产。 */
export const PromoClipGameplayProofBeatSchema = z.object({
  beat: z.string().min(1),
  assetId: z.string().min(1),
});
/** 供剪辑流程核验的玩法证据位置。 */
export type PromoClipGameplayProofBeat = z.infer<typeof PromoClipGameplayProofBeatSchema>;

/** 中文与英文必须分别提供，显示层不在运行时翻译文案。 */
export const PromoClipLocaleCopySchema = z
  .object({
    zh: z.string().min(1),
    en: z.string().min(1),
  })
  .strict();
/** 两种语言齐备的文案对；下游按当前语言直接取字段。 */
export type PromoClipLocaleCopy = z.infer<typeof PromoClipLocaleCopySchema>;

/** 叠加在画面上的本地化文案及其显示区间。 */
export const PromoClipOverlayTextSchema = z
  .object({
    text: PromoClipLocaleCopySchema,
    /** 显示区间起点，单位秒。 */
    startSec: z.number().nonnegative(),
    /** 显示区间终点，单位秒，必须晚于起点。 */
    endSec: z.number().positive(),
  })
  .refine(({ startSec, endSec }) => endSec > startSec, {
    message: "overlayText.endSec must be greater than startSec",
  });
/** 可单独调整时段的字幕或 CTA 叠加内容。 */
export type PromoClipOverlayText = z.infer<typeof PromoClipOverlayTextSchema>;

/**
 * 单个独立推广片段的规范化结构输出。文案只交给叠加层；剧本不包含视觉模型提示词，也不要求生成画面内出现可读文字。
 */
export const PromoClipScriptSchema = z
  .object({
    hook: PromoClipHookSchema,
    /** 中段镜头（对应设计里的 body 段），2..5 条；游戏名、CTA 与字幕不走这里，由叠加层负责（D-072）。 */
    body: z.array(PromoClipShotSchema).min(2).max(5),
    /** 收尾镜头（payoff 段），1..2 条，落在末 3–4 秒。 */
    payoff: z.array(PromoClipShotSchema).min(1).max(2),
    /** 静音可读文案：不开声音也能看懂的信息。 */
    muteReadable: z.string().min(1),
    /** 声音设计说明（配乐、音效走向）。 */
    audioDirection: z.string().min(1),
    /** 两种画幅各自的构图说明；只有横竖两版。 */
    aspectNotes: z.object({
      "16:9": z.string().min(1),
      "9:16": z.string().min(1),
    }),
    /** 钩子变体，至少一条；每条要能独立评估。 */
    hookVariants: z.array(PromoClipHookVariantSchema).min(1),
    gameplayProofBeat: PromoClipGameplayProofBeatSchema,
    /** 前 3 秒承诺的一句话；与 `promiseFulfilledAtSec` 配对满足 D-111 三秒承诺一致性。 */
    hookPromise: z.string().min(1),
    /** 承诺兑现的时间点，单位秒。 */
    promiseFulfilledAtSec: z.number().nonnegative(),
    /** 叠加字幕/CTA 列表；可以为空。 */
    overlayText: z.array(PromoClipOverlayTextSchema),
    cta: PromoClipLocaleCopySchema,
  })
  .strict();
/** 镜头结构、玩法证明和叠加文案完整的推广片段输出。 */
export type PromoClipScript = z.infer<typeof PromoClipScriptSchema>;
