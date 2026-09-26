/** 项目共享的创作资料 schema：内置或项目级风格、题材策略、记忆与版本快照。 */
import { z } from "zod";

/** 项目可复用的导演风格；这些字段会作为生成规则注入图像与视频提示词。 */
export const DirectorStyleSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** `null` 表示内置条目；非空时归属于对应项目。 */
  projectId: z.string().nullable().default(null),
  artStyle: z.string().default(""),
  cameraLanguage: z.string().default(""),
  colorRules: z.string().default(""),
  lineArt: z.string().default(""),
  storyboardDensity: z.string().default(""),
  lighting: z.string().default(""),
  pacing: z.string().default(""),
  performanceRules: z.string().default(""),
  /** 追加到图像或视频提示词末尾的补充规则。 */
  promptFragment: z.string().default(""),
});
/** `projectId` 区分内置风格（`null`）与项目私有风格。 */
export type DirectorStyle = z.infer<typeof DirectorStyleSchema>;

/** 按题材配置的改编与叙事节奏策略。 */
export const GenreStrategySchema = z.object({
  id: z.string(),
  genre: z.string(),
  displayName: z.string(),
  adaptationStrategy: z.string().default(""),
  narrativePacing: z.string().default(""),
  hookPatterns: z.string().default(""),
  audienceNotes: z.string().default(""),
});
/** 提供改编策略与节奏、钩子和受众提示的题材配置。 */
export type GenreStrategy = z.infer<typeof GenreStrategySchema>;

/**
 * 项目级创作记忆在召回时通过工具读取，不写入 system prompt；这样记忆变化不会破坏提示词缓存稳定性。
 */
export const CreativeMemorySchema = z.object({
  id: z.string(),
  projectId: z.string(),
  kind: z.enum([
    "user_preference",
    "project_setting",
    "character_consistency",
    "style_lock",
    "model_habit",
    "revision_feedback",
  ]),
  title: z.string(),
  content: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
/** 通过 `kind` 区分偏好、项目设定、一致性约束和修订反馈等记忆。 */
export type CreativeMemory = z.infer<typeof CreativeMemorySchema>;

/** 可版本化对象的快照，用于回滚到指定版本。 */
export const VersionSnapshotSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  objectKind: z.string(),
  objectId: z.string(),
  version: z.number().int().nonnegative(),
  snapshot: z.string(),
  note: z.string().default(""),
  createdAt: z.number(),
});
/** 通过对象类型、对象 ID 和版本号定位可回滚的历史状态。 */
export type VersionSnapshot = z.infer<typeof VersionSnapshotSchema>;
