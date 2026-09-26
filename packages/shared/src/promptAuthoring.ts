/**
 * 提示词生成入口的共享请求契约，固定目标类型、依赖快照及审核/翻译模式。
 */
import { z } from "zod";

/** 可由提示词生成流程直接处理的业务目标。 */
export const PromptTargetKind = z.enum([
  "asset",
  "derived_asset",
  "storyboard",
  "video_track",
  "image_flow",
]);
/** 提示词可作用的目标类别；`image_flow` 指图像流生成目标，不是资产或分镜行。 */
export type PromptTargetKind = z.infer<typeof PromptTargetKind>;

/** 当前生成请求的写入方式：`generate` 用于目标还没提示词，`regenerate` 用于覆盖已有提示词。 */
export const PromptGenerationMode = z.enum(["generate", "regenerate"]);
/** 由调用入口按目标当前是否已有提示词选定。 */
export type PromptGenerationMode = z.infer<typeof PromptGenerationMode>;

/** 依赖项对提示词生成的约束强度。 */
export const PromptDependencyRequirement = z.enum([
  "required",
  "conditional",
  "optional",
  "forbidden",
]);
/** 依赖缺失时必需、按条件决定、允许省略或明确禁止的约束级别。 */
export type PromptDependencyRequirement = z.infer<typeof PromptDependencyRequirement>;

/** 依赖项在结果中的处理方式，供收据审计使用。 */
export const PromptDependencyConsumption = z.enum([
  "emit",
  "constrain",
  "format",
  "reference",
  "validate",
  "bind",
  "audit",
  "omit",
]);
/** 依赖在结果中的消费方式标签，可多选；`omit` 表示明确没进入结果，其余取值由生成入口逐项登记。 */
export type PromptDependencyConsumption = z.infer<typeof PromptDependencyConsumption>;

/** 生成提示词时冻结的一项输入依赖及其审计摘要。 */
export const PromptDependencyNodeSchema = z.object({
  /** 稳定节点标识，供收据引用。 */
  id: z.string(),
  /** 依赖数据的来源标识。 */
  source: z.string(),
  /** 缺失或不满足时对生成的约束。 */
  requirement: PromptDependencyRequirement,
  /** 依赖进入提示词的顺序；用于保持拼装稳定。 */
  order: z.number().int().nonnegative(),
  /** 依赖内容指纹，用于保存前检测输入是否变化。 */
  fingerprint: z.string(),
  /** 供审计展示的截断 JSON 摘要。 */
  summary: z.string(),
  /**
   * 可选的完整可读描述，仅在事实本身有纯文本表示时提供（例如阻挡节点投影后的空间描述）。
   * summary 始终是截断的 JSON 审计片段；预览界面优先展示 detail，缺省时回退到 summary。
   */
  detail: z.string().optional(),
});
/** 通过节点 schema 校验后的依赖项。 */
export type PromptDependencyNode = z.infer<typeof PromptDependencyNodeSchema>;

/** 一项依赖在生成结果中的消费证据。 */
export const PromptDependencyReceiptSchema = z.object({
  /** 对应 PromptDependencyNode 的 id。 */
  nodeId: z.string(),
  consumption: z.array(PromptDependencyConsumption).min(1),
  /** 描述消费位置或验证依据的审计文本。 */
  evidence: z.string(),
});
/** 通过收据 schema 校验后的依赖消费记录。 */
export type PromptDependencyReceipt = z.infer<typeof PromptDependencyReceiptSchema>;

/** 一次生成所依据的完整依赖快照及其整体指纹。 */
export const PromptDependencyManifestSchema = z.object({
  /** manifest 结构版本，固定为 1；改结构时递增，读取方按版本分支。 */
  version: z.literal(1),
  target: z.object({
    kind: PromptTargetKind,
    id: z.string(),
  }),
  /** 依赖节点快照；order 决定提示词拼装顺序。 */
  nodes: z.array(PromptDependencyNodeSchema),
  /** 每个被消费节点对应的证据。 */
  receipts: z.array(PromptDependencyReceiptSchema),
  /** 是否已完成依赖闭合校验。 */
  closed: z.boolean(),
  /** 节点与收据整体指纹，保存时用于识别输入漂移。 */
  fingerprint: z.string(),
});
/** 通过 manifest schema 校验后的依赖快照。 */
export type PromptDependencyManifest = z.infer<typeof PromptDependencyManifestSchema>;

/** 提示词生成接口的标准输入；默认请求新生成且不启用审阅模式。 */
export const GenerateObjectPromptInputSchema = z.object({
  target: z.object({
    kind: PromptTargetKind,
    id: z.string(),
  }),
  mode: PromptGenerationMode.default("generate"),
  /** null 表示不做并发修改检查；有值时保存必须匹配当前提示词指纹。 */
  expectedPromptFingerprint: z.string().nullable().default(null),
  /** null 表示由生成入口按绑定配置解析模型。 */
  authoringModel: z.string().nullable().default(null),
  /**
   * 为 true 时不写数据库，只通过生成流返回候选文本，调用方可先对比再提交；
   * 见 `docs/designs/2026-08-12-提示词可控编辑与增强.md` 的 reviewMode 分支。
   */
  reviewMode: z.boolean().default(false),
  /**
   * 设置后，拼好的 system prompt 末尾追加「改写为目标语言、保持语义与风格」的指令，供生成栏的译文预览入口使用；
   * 见 `docs/designs/2026-08-12-提示词可控编辑与增强.md` D-023。
   */
  translateTo: z.enum(["en", "zh"]).nullable().default(null),
});
/** 通过生成请求 schema 校验并补齐默认值后的输入。 */
export type GenerateObjectPromptInput = z.infer<typeof GenerateObjectPromptInputSchema>;
