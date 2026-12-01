/** 分镜镜头的生成描述、连续性事实和空间调度共享契约。 */
import { z } from "zod";
import { CameraMovement, GenerationState, ShotSize } from "./enums.js";

/** 单镜头内的归一化运动区域；锚点坐标与方向值均限制在声明范围内。 */
export const MotionRegionSchema = z.object({
  id: z.string().min(1),
  label: z.string().default(""),
  /** 画面归一化坐标，x/y 都取 0..1。 */
  anchor: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }),
  /** 水平运动方向强度，只取 -100、-50、0、50、100。 */
  horizontal: z.number().int().min(-100).max(100).multipleOf(50).default(0),
  /** 垂直运动方向强度，取值同 `horizontal`。 */
  vertical: z.number().int().min(-100).max(100).multipleOf(50).default(0),
  /** 与镜头的远近关系，取值同 `horizontal`。 */
  proximity: z.number().int().min(-100).max(100).multipleOf(50).default(0),
});
/** 通过 `MotionRegionSchema` 校验后的运动区域。 */
export type MotionRegion = z.infer<typeof MotionRegionSchema>;

const continuityText = z.string().trim().min(1).max(1_000);

/** 单个角色在当前镜头中的服装、伤情与持有道具状态。 */
export const ShotCharacterContinuityStateSchema = z
  .object({
    characterAssetId: z.string().trim().min(1).max(200),
    costume: z
      .object({
        /** 本镜头使用的服装资产；null 表示沿用角色默认服装。 */
        assetId: z.string().trim().min(1).max(200).nullable().default(null),
        /** 没有服装资产时的文字说明。 */
        description: z.string().trim().max(1_000).default(""),
      })
      .strict()
      .prefault({}),
    /** 伤情等外观变化描述；空串表示无变化。 */
    injury: z.string().trim().max(1_000).default(""),
    /** 持有的道具资产 ID，最多 32 个。 */
    heldPropAssetIds: z.array(z.string().trim().min(1).max(200)).max(32).default([]),
  })
  .strict();
/** 镜头内角色连续性事实。 */
export type ShotCharacterContinuityState = z.infer<typeof ShotCharacterContinuityStateSchema>;

/** 明确允许偏离前镜头连续性状态的一项变更及其原因。 */
export const ShotContinuityAllowedChangeSchema = z
  .object({
    field: z.string().trim().min(1).max(200),
    reason: continuityText,
  })
  .strict();
/** 已说明原因的连续性例外。 */
export type ShotContinuityAllowedChange = z.infer<typeof ShotContinuityAllowedChangeSchema>;

const PopulatedShotContinuityStateSchema = z
  .object({
    /** 契约版本；只有 1 是当前版本，读到其他值按不支持处理。 */
    version: z.literal(1),
    /** 时段（如白天/夜）。可选；省略不等于「与前镜头相同」，取值不同会报 `time_of_day_jump`。 */
    timeOfDay: continuityText.optional(),
    /** 天气。可选；省略不等于「与前镜头相同」，取值不同会报 `weather_jump`。 */
    weather: continuityText.optional(),
    characters: z
      .array(ShotCharacterContinuityStateSchema)
      .max(32)
      .default([])
      .superRefine((characters, context) => {
        const seen = new Set<string>();
        for (const character of characters) {
          if (seen.has(character.characterAssetId)) {
            context.addIssue({
              code: z.ZodIssueCode.custom,
              message: `duplicate character continuity state: ${character.characterAssetId}`,
            });
          }
          seen.add(character.characterAssetId);
        }
      }),
    /** 上一镜的分镜 ID；非 null 时必须与同场次的序列前镜头一致，否则报 `predecessor_mismatch`。 */
    predecessorStoryboardId: z.string().trim().min(1).max(200).nullable().default(null),
    /** 明确允许偏离前镜头的变更及原因，最多 64 条。 */
    allowedChanges: z.array(ShotContinuityAllowedChangeSchema).max(64).default([]),
  })
  .strict();

/** 带版本的镜头连续性事实；空对象只表示旧数据或不可用，不能当作校验通过。 */
export const ShotContinuityStateSchema = z.union([
  z.object({}).strict(),
  PopulatedShotContinuityStateSchema,
]);
/** 可为空的版本化连续性状态契约。 */
export type ShotContinuityState = z.infer<typeof ShotContinuityStateSchema>;

/** 读取连续性状态时区分有效数据与不可用原因，避免把缺失误判为通过。 */
export type ShotContinuityStateReadResult =
  | { status: "available"; value: z.infer<typeof PopulatedShotContinuityStateSchema> }
  | {
      status: "unavailable";
      reason: "missing" | "legacy_empty" | "invalid" | "unsupported_version";
    };

/** 解析连续性状态并保留缺失、旧空值、格式错误和版本不支持的区别。 */
export function readShotContinuityState(value: unknown): ShotContinuityStateReadResult {
  if (value === undefined || value === null) {
    return { status: "unavailable", reason: "missing" };
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    return { status: "unavailable", reason: "invalid" };
  }
  if (Object.keys(value).length === 0) {
    return { status: "unavailable", reason: "legacy_empty" };
  }
  if ((value as { version?: unknown }).version !== 1) {
    return { status: "unavailable", reason: "unsupported_version" };
  }
  const parsed = PopulatedShotContinuityStateSchema.safeParse(value);
  return parsed.success
    ? { status: "available", value: parsed.data }
    : { status: "unavailable", reason: "invalid" };
}

/**
 * 镜头音效类别词表（设计稿 2026-10-12-音色设计与本地音效素材库 D-411）。
 * `amb.*` 是持续的环境床，`sfx.*` 是离散的一次性音效，`other` 表示词表未覆盖，由下游报 `sfx_unmapped`。
 */
export const SOUND_EFFECT_CATEGORIES = [
  "amb.room_tone",
  "amb.construction_piling",
  "amb.fan_hum",
  "amb.hvac_aircon",
  "amb.fluorescent_hum",
  "amb.city_traffic",
  "amb.rain_thunder",
  "amb.wind",
  "amb.elevator",
  "amb.car_interior",
  "amb.crowd_press",
  "sfx.phone_ui",
  "sfx.keyboard_mouse",
  "sfx.footsteps",
  "sfx.paper",
  "sfx.door",
  "sfx.chair_furniture",
  "sfx.pen_marker",
  "sfx.cup_bottle",
  "sfx.cloth_zip",
  "sfx.body_breath",
  "other",
] as const;
/** 镜头音效类别。 */
export const SoundEffectCategorySchema = z.enum(SOUND_EFFECT_CATEGORIES);
export type SoundEffectCategory = z.infer<typeof SoundEffectCategorySchema>;

/** 单条画内音效：描述文本、素材类别与可选的镜内触发秒数。 */
export const SoundEffectSchema = z
  .object({
    text: z.string().trim().min(1).max(200),
    category: SoundEffectCategorySchema,
    /** 镜内触发时刻（秒，相对镜头起点）；省略表示不限定，由混音规划均匀排布或铺满整镜。 */
    atSec: z.number().nonnegative().optional(),
  })
  .strict();
export type SoundEffect = z.infer<typeof SoundEffectSchema>;

/**
 * 单个分镜镜头的结构化视频描述，是模型专用提示词的唯一事实来源。
 * 构建器只能重排表达，不能补造资产、台词、镜头或情节。
 */
export const VideoDescSchema = z.object({
  /** 给视频模型的运动描述；与 `scene`、`assetIds` 一起构成提示词素材。 */
  visual: z.string().default(""),
  /** 场景描述；无场景信息时为空。 */
  scene: z.string().default(""),
  /** 镜头中出现的资产 ID。 */
  assetIds: z.array(z.string()).default([]),
  shotSize: ShotSize.default("medium"),
  cameraMovement: CameraMovement.default("static"),
  /** 运镜强度，取值 low/medium/high。 */
  cameraIntensity: z.enum(["low", "medium", "high"]).default("medium"),
  motionRegions: z.array(MotionRegionSchema).max(5).default([]),
  characterAction: z.string().default(""),
  emotion: z.string().default(""),
  lighting: z.string().default(""),
  /** 机位说明（如过肩、正反打的一方）；未规划时为空串。 */
  cameraPosition: z.string().default(""),
  /** 轴线与视线方向说明，供对话镜头保持 180 度轴线；未规划时为空串。 */
  axisNote: z.string().default(""),
  dialogue: z
    .array(
      z.object({
        /** 说话角色资产 ID；null 表示旁白或无主台词。 */
        characterAssetId: z.string().nullable().default(null),
        speaker: z.string().default(""),
        line: z.string(),
        /** 对白、旁白或内心独白的类型标记。 */
        kind: z.string().default("dialogue"),
      }),
    )
    .default([]),
  /** 画内音效描述列表；不含配乐。 */
  soundEffects: z.array(SoundEffectSchema).default([]),
  /** 与具体 provider 无关、可持久保存的镜头连续性事实。 */
  continuityState: ShotContinuityStateSchema.optional(),
});

/** 有效对白是配音入口、合成与交付共同使用的镜头文本。兼容早期没有说话人名字的行。 */
export function storyboardDialogueLines(videoDesc: unknown) {
  const parsed = VideoDescSchema.shape.dialogue.safeParse(
    (videoDesc as { dialogue?: unknown } | null)?.dialogue,
  );
  return parsed.success
    ? parsed.data
        .filter(({ line }) => line.trim())
        .map((entry) => ({ ...entry, line: entry.line.trim() }))
    : [];
}
/** 视频描述的应用类型；调用方可暂不提供镜头强度、运动区域、机位与轴线说明（解析时由 schema 补默认值）。 */
export type VideoDesc = Omit<
  z.infer<typeof VideoDescSchema>,
  "cameraIntensity" | "motionRegions" | "cameraPosition" | "axisNote"
> & {
  cameraIntensity?: "low" | "medium" | "high";
  motionRegions?: MotionRegion[];
  cameraPosition?: string;
  axisNote?: string;
};

/** 一次重试的时间戳与原因记录。 */
export const RetryRecordSchema = z.object({
  /** 重试时间，Unix 毫秒。 */
  at: z.number(),
  reason: z.string().default(""),
});

/**
 * > ⚠️ 非持久化契约：与 packages/db/src/schema.ts 对应表已漂移且当前无生产消费方；禁止用于解析数据库行。删除或收口见 2026-09-26 全仓审查台账。
 * 一条分镜行及其生成状态、素材引用和显示信息。
 */
export const StoryboardSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  /** 持久归属的剧本分集 ID；空值表示尚未绑定分集。 */
  scriptEpisodeId: z.string().nullable().default(null),
  /** 仅用于展示和排序，关系关联必须使用 `scriptEpisodeId`。 */
  episode: z.number().int().positive().default(1),
  /** 场次编号；与 `videoDesc.scene` 的文字场景描述是两回事。 */
  sceneNo: z.number().int().nonnegative().default(0),
  /** 分集内的镜头顺序，从 0 开始。 */
  order: z.number().int().nonnegative(),
  /** 镜头时长，单位秒。 */
  durationSec: z.number().nonnegative().default(3),
  /** 所属视频轨 ID；null 表示未分配轨道。 */
  trackId: z.string().nullable().default(null),
  /** 关键帧图像的提示词；运动描述放在 `videoDesc.visual`，两者分开保存。 */
  visualPrompt: z.string().default(""),
  /** 视频生成的结构化描述，是模型专用提示词的唯一事实来源。 */
  videoDesc: VideoDescSchema.prefault({}),
  /** Legacy: 旧版 JSON 资产 ID 列表，新代码用有序的 `storyboardAssets` join；旧行清理完成后删除。 */
  relatedAssetIds: z.array(z.string()).default([]),
  /** 关键帧图，Data Root 相对路径；null 表示还没有生成图。 */
  imagePath: z.string().nullable().default(null),
  /** 是否需要生成关键帧图；图已产出或明确不需要时置 false，默认 true。 */
  needsImageGeneration: z.boolean().default(true),
  /** 关键帧图的生成状态；与视频轨自己的 `state` 无关。 */
  generationState: GenerationState.default("idle"),
  /** 图像生成失败原因；null 表示没有失败记录。 */
  failureReason: z.string().nullable().default(null),
  /** 重试历史，按发生顺序追加。 */
  retries: z.array(RetryRecordSchema).default([]),
  /** 叠加在镜头上的字幕文本。 */
  subtitle: z.string().default(""),
  /** 创建时间，Unix 毫秒。 */
  createdAt: z.number(),
  /** 最近更新时间，Unix 毫秒。 */
  updatedAt: z.number(),
});
/** 通过 `StoryboardSchema` 校验后的分镜行。 */
export type Storyboard = z.infer<typeof StoryboardSchema>;

/**
 * 分镜行与资产的有序多对多关系，替代 `relatedAssetIds` JSON。
 * `order` 决定生成分镜图时参考图送入模型的顺序。
 */
export const StoryboardAssetSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  storyboardId: z.string(),
  assetId: z.string(),
  /** 关联的是基础资产还是派生资产。 */
  assetKind: z.enum(["asset", "derived_asset"]).default("asset"),
  order: z.number().int().nonnegative().default(0),
});
/** 经校验的分镜资产关联记录。 */
export type StoryboardAsset = z.infer<typeof StoryboardAssetSchema>;

/** 空间调度舞台宽深的允许范围，单位米。 */
export const BLOCKING_STAGE_LIMITS = { minM: 1, maxM: 200 } as const;
/** 单个空间调度布局最多容纳的角色标记数。 */
export const BLOCKING_MAX_ACTORS = 12;

/**
 * 摄影机位置、离地高度与朝向；高度单位米，角度单位度。
 * `x`/`y` 是舞台坐标：原点在舞台中心，范围是舞台宽深的一半（越界由编辑器夹取，schema 不限制）。
 */
const BlockingCameraPoseSchema = z
  .object({
    x: z.number(),
    y: z.number(),
    /** 离地高度，单位米，0..20。 */
    heightM: z.number().min(0).max(20),
    /** 水平朝向角，单位度，0..359。 */
    facingDeg: z.number().min(0).max(359),
  })
  .strict();
/** 空间调度中的摄影机姿态。 */
export type BlockingCameraPose = z.infer<typeof BlockingCameraPoseSchema>;

/** 舞台上的一个角色标记；`x`/`y` 与摄影机同一舞台坐标系。 */
export const BlockingActorSchema = z
  .object({
    id: z.string().min(1),
    /** null 表示纯文字角色，没有对应资产。 */
    assetId: z.string().nullable(),
    label: z.string().min(1).max(64),
    x: z.number(),
    y: z.number(),
    /** 水平朝向角，单位度，0..359。 */
    facingDeg: z.number().min(0).max(359),
  })
  .strict();
/** 舞台上的角色标记；坐标与姿态由空间调度消费。 */
export type BlockingActor = z.infer<typeof BlockingActorSchema>;

/** 摄影机调度：姿态字段沿用 `BlockingCameraPoseSchema`，另加景别与运动终点。 */
export const BlockingCameraSchema = BlockingCameraPoseSchema.extend({
  shotSize: ShotSize.default("medium"),
  /** 运动终点姿态；null 表示固定机位。 */
  endPose: BlockingCameraPoseSchema.nullable().default(null),
}).strict();
/** 带景别与可选终点姿态的摄影机调度。 */
export type BlockingCamera = z.infer<typeof BlockingCameraSchema>;

/**
 * 单条分镜的完整空间调度：舞台尺寸、角色标记和摄影机姿态。
 * 空对象由外层契约表示「未提供调度」，此处只校验非空布局。
 */
const PopulatedStoryboardBlockingSchema = z
  .object({
    version: z.literal(1),
    stage: z
      .object({
        widthM: z.number().min(BLOCKING_STAGE_LIMITS.minM).max(BLOCKING_STAGE_LIMITS.maxM),
        depthM: z.number().min(BLOCKING_STAGE_LIMITS.minM).max(BLOCKING_STAGE_LIMITS.maxM),
      })
      .strict(),
    actors: z
      .array(BlockingActorSchema)
      .max(BLOCKING_MAX_ACTORS)
      .default([])
      .superRefine((actors, ctx) => {
        const seen = new Set<string>();
        for (const actor of actors) {
          if (seen.has(actor.id)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `duplicate actors[].id: ${actor.id}`,
            });
            return;
          }
          seen.add(actor.id);
        }
      }),
    camera: BlockingCameraSchema,
  })
  .strict();
/** 已填充空间调度的校验结果。 */
export type PopulatedStoryboardBlocking = z.infer<typeof PopulatedStoryboardBlockingSchema>;

/**
 * 单条分镜的版本化空间调度契约。空对象表示没有调度；其他输入必须完整通过布局校验。
 * 非法输入必须失败关闭，调用方不得把解析失败降级为空对象。
 */
export const StoryboardBlockingSchema = z.union([
  z.object({}).strict(),
  PopulatedStoryboardBlockingSchema,
]);
/** 空布局或完整空间调度二选一。 */
export type StoryboardBlocking = z.infer<typeof StoryboardBlockingSchema>;

/** 判断空间调度是否为空；空布局不触发依赖节点，也不改变提示词。 */
export function isEmptyBlocking(blocking: StoryboardBlocking): blocking is Record<string, never> {
  return Object.keys(blocking).length === 0;
}
