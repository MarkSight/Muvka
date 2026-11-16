/**
 * 描述 provider 模型与工作流接受的输入、返回的输出，以及字段约束。
 */
import { z } from "zod";
import { ModelKind, VideoPromptFormat } from "./enums.js";
import { DEFAULT_RESOLUTION } from "./projectOptions.js";

/**
 * `@muvka/providers` 的 `project` 引擎读取这些声明，将角色化素材映射到模型所需字段。
 * 契约中没有供应商提供的可执行代码，适配规则由统一投影器解释。
 */

/**
 * 单项输入素材的语义角色，保留首帧、身份参考、风格参考等用途信息。
 * 仅标记 image/audio/video 媒体类型无法表达这些用途差异。
 */
export const SlotRole = z.enum([
  // 图片与视频的视觉输入。
  "first_frame",
  "last_frame",
  "identity_ref",
  "style_ref",
  "motion_video",
  // 音频输入。
  "audio_follow", // 模型需遵循的现成音频片段，例如口型或时序。
  "audio_reference", // 原生音频输出使用的参考音轨。
  "sfx_text", // 由模型并入提示词的声音描述。
  // 语音合成输入。
  "voice_text", // 需要朗读的文本。
  "voice_id", // 需要使用的已声明声音。
  // 图像蒙版编辑输入。
  "edit_source", // 被编辑的原图。
  "edit_mask", // 编辑区蒙版：白 = 编辑，黑 = 保留，PNG，与原图同尺寸。
]);
export type SlotRole = z.infer<typeof SlotRole>;

/** 输入槽位的值写入请求载荷时使用的编码方式。 */
const SlotEncoding = z.enum(["url", "url_array", "string", "base64", "base64_array", "number"]);
type SlotEncoding = z.infer<typeof SlotEncoding>;

/**
 * API 接受的一项输入。`field` 指定载荷位置：HTTP API 使用普通键，ComfyUI 工作流使用节点路径。
 * 两种形式共用同一个投影器。
 */
const ContractSlotSchema = z.object({
  role: SlotRole,
  required: z.boolean().default(false),
  /** 此 API 对该角色接受的数量下限。 */
  min: z.number().int().nonnegative().default(0),
  /** 此 API 对该角色接受的数量上限。 */
  max: z.number().int().positive().default(1),
  /** 请求载荷中的字段名或工作流节点路径。 */
  field: z.string(),
  /** 将输入值写入载荷时使用的编码，默认按 URL 传递。 */
  as: SlotEncoding.default("url"),
  /**
   * API 要求此角色但用户没有对应素材时，是否可由前置步骤生成（例如补首帧）。
   * 为 false 时，缺少必填素材会使整个目标不可用。
   */
  prepFillable: z.boolean().default(false),
});
/** 描述一个语义角色的数量约束、目标字段和编码方式。 */
export type ContractSlot = z.infer<typeof ContractSlotSchema>;

/**
 * 时长与分辨率的配对约束，两者不能独立判断；例如模型可能只允许短时长使用 1080p。
 * 每项列出对应分辨率允许的时长。
 */
const DurationResolutionSchema = z.object({
  duration: z.array(z.number()).default([5]),
  resolution: z.array(z.string()).default([DEFAULT_RESOLUTION]),
});

/** API 载荷中固定标量字段对应的键名。 */
export const ScalarFieldsSchema = z
  .object({
    model: z.string().default("model"),
    prompt: z.string().default("prompt"),
    /** 负向提示词对应的载荷键；空字符串表示 API 不支持该字段。 */
    negative: z.string().default(""),
    aspect: z.string().default("aspect_ratio"),
    duration: z.string().default("duration"),
    resolution: z.string().default("resolution"),
  })
  .prefault({});

/** 描述模型类型、输入槽位、媒体参数和标量字段名的完整输入契约。 */
export const InputContractSchema = z.object({
  kind: ModelKind,
  /** 结构化提示词格式；为 null 时原样传递提示词。 */
  promptFormat: VideoPromptFormat.nullable().default(null),
  slots: z.array(ContractSlotSchema).default([]),
  aspectRatios: z.array(z.string()).default([]),
  durationResolution: z.array(DurationResolutionSchema).default([]),
  /** 音频支持状态：true 表示始终启用，false 表示不支持，optional 表示跟随请求。 */
  audio: z.union([z.literal(true), z.literal(false), z.literal("optional")]).default(false),
  scalarFields: ScalarFieldsSchema,
});
/** 供目标选择和载荷构建使用的模型入参能力数据。 */
export type InputContract = z.infer<typeof InputContractSchema>;

/**
 * 声明式响应读取规则。provider 声明候选 JSON 路径，由统一提取器依次读取。
 * 提交响应已有结果路径时视为同步完成；否则通过任务 id 进入轮询。
 */
export const OutputContractSchema = z.object({
  taskIdPaths: z.array(z.string()).default(["id", "task_id", "taskId", "data.id"]),
  statusPaths: z.array(z.string()).default(["status", "state", "data.status"]),
  doneValues: z.array(z.string()).default(["succeeded", "success", "completed", "done"]),
  failValues: z.array(z.string()).default(["failed", "error", "cancelled", "canceled", "expired"]),
  resultPaths: z
    .array(z.string())
    .default(["url", "result_url", "data.url", "output.url", "data.output.url"]),
  errorPaths: z.array(z.string()).default(["error.message", "message", "data.error.message"]),
});
/** 供统一响应提取器读取任务 id、状态、结果和错误的路径词汇表。 */
export type OutputContract = z.infer<typeof OutputContractSchema>;

/**
 * 工作流或模型在某种风格领域的适配度，用于结构能力相同的目标之间排序。
 * `strength` 范围为 0 到 1，作为同领域目标的质量先验和并列决胜值。
 */
export const StyleCapabilitySchema = z.object({
  domain: z.string(),
  strength: z.number().min(0).max(1).default(0.5),
});
/** 用于比较可执行同一任务的候选目标的风格排序提示。 */
type StyleCapability = z.infer<typeof StyleCapabilitySchema>;
