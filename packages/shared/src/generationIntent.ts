/** 将用户创作意图规范化为可由不同 provider 契约投影的共享请求。 */
import { z } from "zod";
import {
  InputContractSchema,
  OutputContractSchema,
  SlotRole,
  StyleCapabilitySchema,
} from "./contract.js";
import { GenerationModeSchema } from "./creativePlan.js";
import { ModelKind } from "./enums.js";

/**
 * 系统为单项生成收集的角色化素材全集，执行引擎再按选中目标的契约投影。
 * 不同请求通过填入哪些槽位表达差异，不另造请求结构；用户选择会在 `request` 中形成上限。
 */

/** 一份输入素材及其在本次生成中的角色。 */
export const IntentMaterialSchema = z.object({
  role: SlotRole,
  /** 文件路径、URL，或 voice_text／voice_id 使用的字面文本。 */
  value: z.string(),
  /** 供界面识别素材的名称，例如身份参考图对应的角色名。 */
  label: z.string().optional(),
});
/** 投影器接收的单份角色化素材载荷。 */
export type IntentMaterial = z.infer<typeof IntentMaterialSchema>;

/** 项目或集数希望遵循的目标美术风格。 */
export const StyleTargetSchema = z.object({
  domain: z.string(),
  descriptors: z.array(z.string()).default([]),
});
/** 目标风格的领域和描述词。 */
export type StyleTarget = z.infer<typeof StyleTargetSchema>;

/** 用户明确选择的执行上限；模型能力更大时也不能擅自增加素材数量或音频输出。 */
export const IntentRequestSchema = z
  .object({
    /** 每种素材角色允许实际使用的数量上限。 */
    maxByRole: z.record(z.number().int().nonnegative()).default({}),
    /** 用户是否需要人声。 */
    wantsVoice: z.boolean().default(false),
    /** 用户或方案是否要求模型原生生成音频。 */
    wantsNativeAudio: z.boolean().default(false),
  })
  .default({});
/** 用户对素材数量和音频行为的约束。 */
export type IntentRequest = z.infer<typeof IntentRequestSchema>;

/** 归一化生成请求；旧调用可省略新增的固定控制与方案关联字段。 */
export const GenerationIntentSchema = z.object({
  /** 当前请求生成的模态；决定后续选用的 provider 契约。 */
  modality: ModelKind,
  /** 当前素材的提示文本；`negative` 是支持负向提示词的 provider 使用的排除内容。 */
  content: z
    .object({ text: z.string().default(""), negative: z.string().optional() })
    .default({ text: "" }),
  /** 已收集的角色化输入；引擎会依用户上限和候选契约筛选。 */
  material: z.array(IntentMaterialSchema).default([]),
  /** 用户选择的素材数量和音频上限。 */
  request: IntentRequestSchema,
  /** 期望画幅；null 表示用户未指定。 */
  aspect: z.string().nullable().default(null),
  /** 期望时长，单位为秒；null 表示未指定。 */
  durationSec: z.number().positive().nullable().default(null),
  /** 期望分辨率；null 时由目标模型或策略决定。 */
  resolution: z.string().nullable().default(null),
  /** 可选的项目或集数风格目标。 */
  styleTarget: StyleTargetSchema.nullable().default(null),
  // 明确的执行参数由 recipe 编译器映射到 provider 输入，不能静默丢弃。
  /** 本次请求固定使用的随机种子；旧调用为 null，未指定时由提交方生成并固定。 */
  seed: z.number().int().min(0).max(4_294_967_295).nullable().default(null),
  /** 输出帧率策略；旧调用为 null，表示使用 provider 默认值。 */
  frameRatePolicy: z.enum(["provider_native", "24fps"]).nullable().default(null),
  // 方案驱动与旧式请求共用此提交入口；旧调用不携带生产方案字段。
  /** 本次请求的封闭生产模式；旧式临时请求为 null。 */
  mode: GenerationModeSchema.nullable().default(null),
  /** 本次请求所属方案；旧式临时请求为 null。 */
  planRef: z
    .object({
      planId: z.string().min(1).max(128),
      revision: z.number().int().nonnegative(),
    })
    .strict()
    .nullable()
    .default(null),
  /** 本次请求要完成的生成组；旧式临时请求为 null。 */
  groupId: z.string().min(1).max(128).nullable().default(null),
});
/** 可跨 provider 投影的统一生成意图。 */
export type GenerationIntent = z.infer<typeof GenerationIntentSchema>;

/** 可选生成目标及其输入输出契约和适配元数据；排序器选择目标，投影器据此编译请求。 */
export const GenerationCandidateSchema = z.object({
  /** 执行器用此不透明引用还原 provider、模型或工作流。 */
  ref: z.object({
    providerId: z.string(),
    modelName: z.string().optional(),
    workflowId: z.string().optional(),
  }),
  kind: ModelKind,
  /** 选择器展示名称，不暴露 provider 请求载荷细节。 */
  displayName: z.string().default(""),
  input: InputContractSchema,
  output: OutputContractSchema.default({}),
  styles: z.array(StyleCapabilitySchema).default([]),
  /** 用户固定的目标在排序时优先考虑。 */
  pinned: z.boolean().default(false),
  /** 相对单位成本提示；0 表示免费或本地执行，供成本策略排序使用。 */
  costHint: z.number().nonnegative().default(0),
});
/** 排序器可选用的 provider 或工作流及其契约信息。 */
export type GenerationCandidate = z.infer<typeof GenerationCandidateSchema>;
