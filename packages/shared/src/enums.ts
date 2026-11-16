/** 共享领域枚举与其 Zod schema，供任务、资产和生产流程复用。 */
import { z } from "zod";
/** 资产、图片、分镜、视频和音频共用的生成生命周期。 */
export const GenerationState = z.enum([
  "idle",
  "queued",
  "generating",
  "succeeded",
  "failed",
  "cancelled",
]);
export type GenerationState = z.infer<typeof GenerationState>;

export const ACTIVE_GENERATION_STATES = [
  "queued",
  "generating",
] as const satisfies readonly GenerationState[];
/** 仍会占用活动生成队列的状态，供轮询和并发控制统一判断。 */
export type ActiveGenerationState = (typeof ACTIVE_GENERATION_STATES)[number];

const ACTIVE_GENERATION_STATE_SET: ReadonlySet<unknown> = new Set(ACTIVE_GENERATION_STATES);

/** 判断未知状态是否属于仍在执行或排队的生成状态。 */
export function isActiveGenerationState(state: unknown): state is ActiveGenerationState {
  return ACTIVE_GENERATION_STATE_SET.has(state);
}

/** 后台任务队列自身的状态；不与具体生成对象的生命周期混用。 */
export const TaskState = z.enum(["pending", "running", "succeeded", "failed", "cancelled"]);
export type TaskState = z.infer<typeof TaskState>;

/** worker 可处理的任务类型；新类型需对应已注册的消费者。 */
export const TaskType = z.enum([
  "creative_document_generation",
  "story_bible_generation",
  "chapter_outline_generation",
  "chapter_writing",
  "chapter_event_extraction",
  "asset_extraction",
  "asset_feature_extraction",
  "prompt_generation",
  "asset_image_generation",
  "derived_asset_generation",
  "storyboard_image_generation",
  "image_flow_generation",
  "video_prompt_generation",
  "video_generation",
  // 首页生成与项目选择共用同一种任务类型；私有与项目范围沿用同一队列。
  // 任务由 generations API 在服务端创建，页面路由和 agent 工具不能直接创建。
  "creation_generation",
  "native_av_generation",
  "video_lipsync",
  "video_composite",
  "delivery_gate_check",
  // 成片装配：一集（或全片合集）从轨成片到可交付成片，页面路由入口，Agent 不可直接创建。
  "delivery_assembly",
  "voice_binding",
  "tts_generation",
  // 音色设计（描述 → 试听候选）与上传克隆样本校验：产出待选锚点，由用户选定。
  "voice_design",
  "voice_clone_prepare",
  // 内置音效配方渲染入库：ffmpeg 程序化合成，不调用任何 provider。
  "sound_recipe_render",
  "export",
  // 各场景专用的任务类型。
  // video_course 场景。
  "lesson_plan_generation",
  "slide_generation",
  "avatar_generation",
  // ad_series 场景。
  "concept_generation",
  "variant_generation",
  // game_video 场景。
  "level_generation",
  "gameplay_capture",
  "branch_design_generation",
  "branch_assembly",
  // 统一生产流程中，一个已入队的 ProductionRun 操作单元。
  // 只有生产运行 worker 注册后才开放入口，避免任务无人消费。
  "production_operation",
  // 能力升级三期（2026-11-05）：全部只有页面路由入口（识别另有 worker 内部链），Agent 不可创建。
  // 图像精修：局部 / 标记 / 光影重绘出新候选，不写目标状态。
  "image_refinement",
  // 宫格切分：纯本地裁切回填，不调模型。
  "image_grid_split",
  // 参考视频拉片：切镜、抽帧、逐镜视觉说明与节奏小结。
  "reference_breakdown",
  // 语音识别：参考片台词逐块识别。
  "speech_transcription",
  // 项目包导入 / 克隆：把切片库写成一个新项目。
  "project_archive_import",
  // 媒体兼容预览：为浏览器不能解码的媒体生成预览副本。
  "media_compat_preview",
  // 个人连接试生成：只验连接与模型，结果是诊断文件。
  "provider_trial",
  // 配音剪辑：对音频候选做裁剪 / 拼接 / 变速，产出新候选。
  "audio_candidate_edit",
]);
export type TaskType = z.infer<typeof TaskType>;

/** 项目资产的语义类别，扩展类别按对应场景使用。 */
export const AssetType = z.enum([
  "character",
  "scene",
  "prop",
  "clip",
  "audio",
  // 游戏与广告场景扩展的资产类型。
  "environment",
  "weapon",
  "vehicle",
  "logo",
  "product_shot",
  "ui_element",
  "gameplay_clip",
  "card_art",
  "ui_capture",
]);
export type AssetType = z.infer<typeof AssetType>;

/** 衍生资产表达的变化维度，例如服装、伤势或昼夜状态。 */
export const DerivationKind = z.enum([
  "outfit",
  "expression",
  "injured",
  "age",
  "time_of_day",
  "damaged",
  "pose",
  "other",
]);
export type DerivationKind = z.infer<typeof DerivationKind>;

/** 项目级剧本规划工作区；生成后的集数剧本存于 script_episodes 行，不属于工作区类型。 */
export const ScriptWorkspaceKind = z.enum(["skeleton", "strategy", "clip_plan"]);
export type ScriptWorkspaceKind = z.infer<typeof ScriptWorkspaceKind>;

/** 五种制作工作区均绑定单个剧本集数，不能按项目级工作区解释。 */
export const ProductionWorkspaceKind = z.enum([
  "shooting_plan",
  "asset_list",
  "storyboard_table",
  "storyboard_panel",
  "video_tracks",
]);
export type ProductionWorkspaceKind = z.infer<typeof ProductionWorkspaceKind>;

/** 视频轨道引用可指向的素材来源类别。 */
export const VideoTrackReferenceKind = z.enum([
  "asset",
  "derived_asset",
  "storyboard_image",
  "audio",
]);
export type VideoTrackReferenceKind = z.infer<typeof VideoTrackReferenceKind>;

/** 统一生成请求支持的模型模态。 */
export const ModelKind = z.enum(["text", "image", "video", "tts", "transcription"]);
export type ModelKind = z.infer<typeof ModelKind>;

/** 提示词构造器支持的视频输入格式。 */
export const VideoPromptFormat = z.enum([
  "multi_reference",
  "first_frame",
  "first_last_frame",
  "seedance_2",
  "wan_2_6_single_image",
  "ltx_paragraph",
  "minimax_h3_reference",
  "minimax_h3_basic",
]);
export type VideoPromptFormat = z.infer<typeof VideoPromptFormat>;

/**
 * `promptFormat` 缺省时的取值。
 *
 * 单独导出而不用 `VideoPromptFormat.options[0]`：zod 4 的 `options` 是只读数组，索引访问
 * 带 `undefined`，在调用点取值就得加非空断言（style/noNonNullAssertion 不允许）。
 */
export const DEFAULT_VIDEO_PROMPT_FORMAT: VideoPromptFormat = "multi_reference";

/** 分镜景别枚举，供规划与镜头描述共享。 */
export const ShotSize = z.enum([
  "extreme_wide",
  "wide",
  "full",
  "medium",
  "medium_close",
  "close_up",
  "extreme_close_up",
]);
export type ShotSize = z.infer<typeof ShotSize>;

/** 摄影机运动枚举，避免各消费方自行拼写运动名称。 */
export const CameraMovement = z.enum([
  "static",
  "pan_left",
  "pan_right",
  "tilt_up",
  "tilt_down",
  "push_in",
  "pull_out",
  "tracking",
  "handheld",
  "crane",
  "orbit",
  "zoom_in",
  "zoom_out",
]);
export type CameraMovement = z.infer<typeof CameraMovement>;

/** 当前界面支持的语言标识。 */
export const Locale = z.enum(["en", "zh", "ja"]);
export type Locale = z.infer<typeof Locale>;
