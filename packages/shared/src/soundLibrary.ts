/**
 * 项目音效素材库（`sound_library_entries`）与项目级素材选择（`project_sound_choices`）的共享契约。
 *
 * 授权枚举刻意只有四种可商用、可改编的类型；NC / ND / 未知无法登记。声音字节只以
 * 媒体版本 id 出现（Data Root 相对引用由媒体版本持有），这里不携带路径。
 */
import { z } from "zod";

/** 素材层：环境床 / 单次音效 / 配乐。 */
export const SoundLibraryLayer = z.enum(["ambient", "sfx", "music"]);
export type SoundLibraryLayer = z.infer<typeof SoundLibraryLayer>;

/** 素材来源：程序合成 / 用户录制 / 授权上传 / 本地模型生成。 */
export const SoundLibrarySource = z.enum([
  "procedural",
  "user_recorded",
  "licensed_upload",
  "local_model",
]);
export type SoundLibrarySource = z.infer<typeof SoundLibrarySource>;

/** 入库技术校验结论。 */
export const SoundQaState = z.enum(["passed", "failed"]);
export type SoundQaState = z.infer<typeof SoundQaState>;

/** 人工听审结论：技术合格不等于听感合格。 */
export const SoundListeningReview = z.enum(["unreviewed", "approved", "rejected"]);
export type SoundListeningReview = z.infer<typeof SoundListeningReview>;

/** 条目状态：停用后不能被新混音选中。 */
export const SoundEntryState = z.enum(["active", "retired"]);
export type SoundEntryState = z.infer<typeof SoundEntryState>;

/** 授权类型；`cc_by` 必须填署名，交付时汇总进署名附件。 */
export const SOUND_LICENSE_KINDS = ["own", "cc0", "cc_by", "commercial_license"] as const;

export const SoundLicenseSchema = z
  .object({
    kind: z.enum(SOUND_LICENSE_KINDS),
    attribution: z.string().min(1).optional(),
    sourceNote: z.string().optional(),
    declaredByUserId: z.string().min(1),
    /** 声明时刻，epoch ms。 */
    declaredAt: z.number().int().nonnegative(),
  })
  .superRefine((license, ctx) => {
    if (license.kind === "cc_by" && !license.attribution)
      ctx.addIssue({
        code: "custom",
        path: ["attribution"],
        message: "cc_by requires attribution",
      });
  });
export type SoundLicense = z.infer<typeof SoundLicenseSchema>;

/** 本地模型生成条目的来源信息。 */
export const SoundModelInfoSchema = z.object({
  provider: z.string(),
  modelFile: z.string(),
  seed: z.number().optional(),
  prompt: z.string().optional(),
});
export type SoundModelInfo = z.infer<typeof SoundModelInfoSchema>;

/** 一条素材库条目的共享结构（与 `sound_library_entries` 行对应）；时间 / 时长单位 ms。 */
export const SoundLibraryEntrySchema = z.object({
  id: z.string(),
  projectId: z.string(),
  /** 声音字节所在的媒体版本（audio）。 */
  mediaVersionId: z.string(),
  layer: SoundLibraryLayer,
  /** 分类 id（如 `amb.room_tone`）；分类表的单一 owner 在后续批次落地。 */
  category: z.string().min(1),
  tags: z.array(z.string()).default([]),
  /** 用户上传时的显示名；内置条目用 `titleKey` 走字典。 */
  title: z.string().default(""),
  titleKey: z.string().nullable().default(null),
  durationMs: z.number().int().nonnegative().nullable().default(null),
  loopable: z.boolean().default(false),
  /** 循环区间 `[start, end)`，单位 ms。 */
  loopStartMs: z.number().int().nonnegative().nullable().default(null),
  loopEndMs: z.number().int().nonnegative().nullable().default(null),
  integratedLufs: z.number().nullable().default(null),
  truePeakDb: z.number().nullable().default(null),
  sampleRateHz: z.number().int().positive().nullable().default(null),
  channels: z.number().int().positive().nullable().default(null),
  source: SoundLibrarySource,
  recipeId: z.string().nullable().default(null),
  recipeVersion: z.number().int().nonnegative().nullable().default(null),
  modelInfo: SoundModelInfoSchema.nullable().default(null),
  license: SoundLicenseSchema,
  qaState: SoundQaState.default("passed"),
  qaReport: z.record(z.string(), z.unknown()).nullable().default(null),
  listeningReview: SoundListeningReview.default("unreviewed"),
  state: SoundEntryState.default("active"),
  createdAt: z.number(),
});
export type SoundLibraryEntry = z.infer<typeof SoundLibraryEntrySchema>;

/** 项目级素材选择的目标：场景环境床（按场景键 + 类别）/ 单集配乐（按剧集 id）。 */
export const ProjectSoundChoiceTarget = z.enum(["scene_bed", "episode_music"]);
export type ProjectSoundChoiceTarget = z.infer<typeof ProjectSoundChoiceTarget>;

/** 一条项目级素材选择：选定某条目，或显式关闭（`disabled`，如「不要配乐」）；二者互斥。 */
export const ProjectSoundChoiceSchema = z
  .object({
    id: z.string(),
    projectId: z.string(),
    targetKind: ProjectSoundChoiceTarget,
    /** 场景键（`scene_bed`）或剧集 id（`episode_music`）。 */
    targetKey: z.string().min(1),
    /** 场景床的素材类别；配乐为空串。 */
    category: z.string().default(""),
    entryId: z.string().nullable().default(null),
    disabled: z.boolean().default(false),
    updatedAt: z.number(),
  })
  .superRefine((choice, ctx) => {
    if ((choice.entryId === null) !== choice.disabled)
      ctx.addIssue({
        code: "custom",
        path: ["entryId"],
        message: "a sound choice is either an entry or an explicit off",
      });
  });
export type ProjectSoundChoice = z.infer<typeof ProjectSoundChoiceSchema>;
