/**
 * provider、模型能力与凭证配置的共享数据契约，限制可用传输策略并统一资源上限。
 */
import { z } from "zod";
import { ModelKind, VideoPromptFormat } from "./enums.js";
import { ModelParameterSpecListSchema } from "./modelParameters.js";
import { DEFAULT_RESOLUTION } from "./projectOptions.js";

/** 宿主侧对文本上下文与生成输出共用的 token 上限。 */
export const TEXT_GENERATION_TOKEN_LIMIT = 256 * 1024;

/** 单次 Agent 请求最多携带的附件数量。 */
export const MAX_AGENT_ATTACHMENTS = 8;
/** 单个 Agent 附件上限，单位 bytes。 */
export const MAX_AGENT_ATTACHMENT_BYTES = 20 * 1024 * 1024;
/** 单个文档类 Agent 附件抽出的文本上限，单位字符；超出在段落边界截断（长篇全文走小说导入）。 */
export const MAX_AGENT_ATTACHMENT_TEXT_CHARS = 60_000;
/** 一轮 Agent 请求里全部文档类附件抽出的文本合计上限，单位字符。 */
export const MAX_AGENT_TURN_ATTACHMENT_TEXT_CHARS = 150_000;
/** 单个参考媒体文件上限，单位 bytes。 */
export const MAX_REFERENCE_MEDIA_BYTES = 100 * 1024 * 1024;
/** 单个生成媒体文件上限，单位 bytes。 */
export const MAX_GENERATED_MEDIA_BYTES = 512 * 1024 * 1024;

/** 闭合的传输策略集合；provider 定义只能选择内置 adapter，不能提供可执行代码。 */
export const TransportKind = z.enum([
  "openai_compatible",
  "anthropic",
  "minimax",
  "openai_image",
  "generic_async_job",
  "generic_tts",
  "generic_transcription",
  "comfyui",
  "seedance_ark",
  "minimax_video",
  "vidu_video",
  "dashscope_video",
  "kling_video",
]);
/** 与 `packages/providers` 里按 `transport` 分派的 adapter 分支一一对应，新增取值必须同时加实现。 */
export type TransportKind = z.infer<typeof TransportKind>;

/** 传输策略发起 HTTP 请求时使用的路径与认证头映射。 */
const EndpointsSchema = z.object({
  baseUrl: z.string().default(""),
  submitPath: z.string().default(""),
  pollPath: z.string().default(""),
  authHeader: z.string().default("Authorization"),
  authPrefix: z.string().default("Bearer "),
});
/** provider 或模型级的请求路径与认证头；模型级覆盖只需给出要改的字段。 */
export type Endpoints = z.infer<typeof EndpointsSchema>;

/**
 * provider 是凭证配置单元；同一 provider 的不同模型可覆盖传输协议和 endpoint，以支持跨 API 的多模态能力。
 * 未提供覆盖时继承 provider 级设置，单一模态配置不必重复填写。
 */
const perModelTransport = {
  transport: TransportKind.optional(),
  endpoints: EndpointsSchema.partial().optional(),
};

/** 文本模型的能力声明与请求路由配置。 */
export const TextModelDefSchema = z.object({
  kind: z.literal("text"),
  name: z.string(),
  modelName: z.string(),
  supportsThinking: z.boolean().default(false),
  /** 模型可接受的上下文 token 数上限。 */
  contextWindow: z.number().int().positive().default(TEXT_GENERATION_TOKEN_LIMIT),
  /** 单次响应允许生成的最大 token 数。 */
  maxOutputTokens: z.number().int().positive().default(TEXT_GENERATION_TOKEN_LIMIT),
  supportsPromptCache: z.boolean().default(false),
  supportsVision: z.boolean().default(false),
  /** 未声明时按不支持处理：能力上报与参考上传都用 `=== true` 判断。 */
  supportsFileUpload: z.boolean().optional(),
  /** 未声明时按不支持处理；只影响 skill 文件能否作为参考上传。 */
  supportsSkillUpload: z.boolean().optional(),
  /** 专属参数只属于图片 / 视频模型；文本模型声明即拒绝。 */
  parameters: z.never().optional(),
  ...perModelTransport,
});

/** 图片模型的输入模式、画幅及参考图能力声明。 */
export const ImageModelDefSchema = z.object({
  kind: z.literal("image"),
  name: z.string(),
  modelName: z.string(),
  /** 输入模式：纯文本、单张参考图或多张参考图。 */
  modes: z.array(z.enum(["text", "single_image", "multi_reference"])).default(["text"]),
  /** 此模型接受的画幅标识。 */
  aspectRatios: z.array(z.string()).default(["1:1", "9:16", "16:9"]),
  /** 未声明时按不支持处理；实际是否发送负向提示词由 worker 与编译层决定。 */
  supportsNegativePrompt: z.boolean().default(false),
  promptLanguage: z.enum(["auto", "en", "zh"]).default("auto"),
  /** 是否支持按参考强度调参；未声明时按不支持处理。 */
  referenceStrengthSupported: z.boolean().default(false),
  /** 是否接受「原图 + 蒙版」的局部编辑；未声明按不支持，只有契约测试或部署证据才可声明 true。 */
  maskEdit: z.boolean().default(false),
  /** 模型专属请求参数；旧定义缺省为空，证据为 null 的规格不呈现。 */
  parameters: ModelParameterSpecListSchema.default([]),
  ...perModelTransport,
});

/** 视频模型的时长、画幅、参考帧与传输能力声明。 */
export const VideoModelDefSchema = z.object({
  kind: z.literal("video"),
  name: z.string(),
  modelName: z.string(),
  promptFormat: VideoPromptFormat,
  /** 单次请求可带的参考图数量上限。 */
  maxReferenceImages: z.number().int().nonnegative().default(0),
  supportsAudio: z.boolean().default(false),
  supportsLipsync: z.boolean().default(false),
  supportsMultiKeyframe: z.boolean().default(false),
  /** 单次生成支持的时长值，单位秒。 */
  durations: z.array(z.number()).default([5]),
  /** provider 声明的可请求清晰度 token。 */
  resolutions: z.array(z.string()).default([DEFAULT_RESOLUTION]),
  /** 此模型接受的成片画幅。 */
  aspectRatios: z.array(z.string()).default(["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"]),
  /** 未声明时按不支持处理；实际是否发送负向提示词由 worker 与编译层决定。 */
  supportsNegativePrompt: z.boolean().default(false),
  promptLanguage: z.enum(["auto", "en", "zh"]).default("auto"),
  /** 是否支持按参考强度调参；未声明时按不支持处理。 */
  referenceStrengthSupported: z.boolean().default(false),
  /** 模型专属请求参数；旧定义缺省为空，证据为 null 的规格不呈现。 */
  parameters: ModelParameterSpecListSchema.default([]),
  ...perModelTransport,
});

/** TTS 模型及其可选音色目录。 */
export const TtsModelDefSchema = z.object({
  kind: z.literal("tts"),
  name: z.string(),
  modelName: z.string(),
  voices: z
    .array(
      z.object({
        title: z.string(),
        voiceId: z.string(),
        gender: z.string().default(""),
        ageHint: z.string().default(""),
        styleHint: z.string().default(""),
      }),
    )
    .default([]),
  /**
   * 模型支持的音色获取方式：`preset` 用声明的预设 voiceId，`design` 由文字描述生成音色，
   * `reference_clone` 用「参考音频 + 逐字转写」克隆。未声明按只支持 preset。
   */
  voiceModes: z.array(z.enum(["preset", "design", "reference_clone"])).default(["preset"]),
  /** 请求体方言：`openai` 为 OpenAI 兼容语音请求，`vllm_omni_qwen3` 额外携带 task_type / ref_audio / ref_text / language。 */
  speechDialect: z.enum(["openai", "vllm_omni_qwen3"]).default("openai"),
  /** 选装的模型须由用户指定，启用共享连接时不参与隐式回退。 */
  requiresExplicitSelection: z.boolean().optional(),
  /** 是否接受语气指令 `instructions`；只有有官方文档或部署证据时才声明 true，未核实一律 false。 */
  supportsInstructions: z.boolean().default(false),
  /** 可传给 `language` 的取值；空数组表示不发送 `language`。 */
  languages: z.array(z.string()).default([]),
  /** 专属参数只属于图片 / 视频模型；TTS 模型声明即拒绝。 */
  parameters: z.never().optional(),
  ...perModelTransport,
});

/** 单次识别请求上传上限，单位 bytes（25 MiB，自评：常见自部署识别服务的默认上限）。 */
export const TRANSCRIPTION_UPLOAD_MAX_BYTES = 25 * 1024 * 1024;
/** 识别响应体上限，单位 bytes（4 MiB）。 */
export const TRANSCRIPTION_RESPONSE_MAX_BYTES = 4 * 1024 * 1024;

/** 语音识别模型：音频进、文字出，只走 `generic_transcription` 传输。 */
export const TranscriptionModelDefSchema = z.object({
  kind: z.literal("transcription"),
  name: z.string(),
  modelName: z.string(),
  /**
   * 响应形状：`segments` = 带逐段起止时间的 JSON；`text` = 只有全文。
   * 只有契约测试或部署证据时才声明 `segments`；未核实一律 `text`。
   */
  responseShape: z.enum(["segments", "text"]).default("text"),
  /** 可传给 `language` 的取值；空数组 = 不发送 `language`（由服务端自动判断）。 */
  languages: z.array(z.string()).default([]),
  /** 专属参数只属于图片 / 视频模型；识别模型声明即拒绝。 */
  parameters: z.never().optional(),
  ...perModelTransport,
});

/** 按 kind 区分文本、图片、视频、TTS 和语音识别模型结构的解析器。 */
export const ModelDefSchema = z.discriminatedUnion("kind", [
  TextModelDefSchema,
  ImageModelDefSchema,
  VideoModelDefSchema,
  TtsModelDefSchema,
  TranscriptionModelDefSchema,
]);
// 运行时 schema 会补 supportsVision=false；公共声明类型仍允许省略，以兼容已有 provider 定义。
/** provider 定义中可声明的文本模型输入类型，保留历史省略 supportsVision 的兼容性。 */
type TextModelDef = Omit<z.infer<typeof TextModelDefSchema>, "supportsVision"> & {
  supportsVision?: boolean;
};
/** provider 定义允许的模型联合类型。 */
export type ModelDef =
  | TextModelDef
  | (Omit<z.infer<typeof ImageModelDefSchema>, "maskEdit" | "parameters"> & {
      maskEdit?: boolean;
      parameters?: z.infer<typeof ImageModelDefSchema>["parameters"];
    })
  | (Omit<
      z.infer<typeof VideoModelDefSchema>,
      "supportsLipsync" | "supportsMultiKeyframe" | "parameters"
    > & {
      supportsLipsync?: boolean;
      supportsMultiKeyframe?: boolean;
      parameters?: z.infer<typeof VideoModelDefSchema>["parameters"];
    })
  | z.infer<typeof TtsModelDefSchema>
  | z.infer<typeof TranscriptionModelDefSchema>;

/** 单个 provider 的完整声明契约与运行时默认值。 */
export const ProviderDefSchema = z.object({
  id: z.string(),
  version: z.string().default("1.0"),
  name: z.string(),
  description: z.string().default(""),
  transport: TransportKind,
  /** 用户连接时填写的凭证或 endpoint 输入定义。 */
  inputs: z
    .array(
      z.object({
        key: z.string(),
        label: z.string(),
        type: z.enum(["text", "password", "url"]),
        required: z.boolean().default(true),
        placeholder: z.string().default(""),
        /**
         * 值由 provider 定义持有（例如官方 endpoint），设置界面不展示此字段。
         * `providerBaseUrl` 始终从 `endpoints.baseUrl` 解析，即使存储中残留旧值也不会覆盖定义。
         */
        fixed: z.boolean().default(false),
      }),
    )
    .default([]),
  /**
   * provider 级默认请求映射；模型的模态使用其他 API 时可单独覆盖 `endpoints` 和 `transport`。
   */
  endpoints: EndpointsSchema.prefault({}),
  models: z.array(ModelDefSchema).default([]),
  /**
   * 集中调度器的默认并发与速率上限。本地服务默认串行以免同时压满单张 GPU；远端 API 可提高并发。
   * 每分钟请求数为 0 表示不限速，用户可在模型连接设置中按连接覆盖。
   */
  defaultConcurrency: z.number().int().positive().default(3),
  defaultRateLimitPerMin: z.number().int().nonnegative().default(0),
});
/** 解析后的 provider 定义；模型类型使用兼容公共输入的联合类型。 */
export type ProviderDef = Omit<z.infer<typeof ProviderDefSchema>, "models"> & {
  models: ModelDef[];
};

/** 从 provider 声明中摘取输入 key 和类型，用于值校验。 */
type ProviderInputDef = Pick<z.infer<typeof ProviderDefSchema>["inputs"][number], "key" | "type">;

/** 单个 provider 输入值（如 API key、URL）的宿主长度上限，单位 UTF-16 码元。 */
export const PROVIDER_INPUT_VALUE_MAX_LENGTH = 4096;

/** 建立输入 key 集合，用来拒绝用户提交定义之外的字段。 */
function declaredProviderInputKeys(def: { inputs: ProviderInputDef[] }): Set<string> {
  return new Set(def.inputs.map((input) => input.key));
}

/**
 * 校验连接输入：拒绝未声明字段并限制值长度；URL 只接受无内嵌凭证的 HTTP(S) 地址。
 */
export function providerInputValuesSchema(def: { inputs: ProviderInputDef[] }) {
  const declared = declaredProviderInputKeys(def);
  const urlKeys = new Set(
    def.inputs.filter((input) => input.type === "url").map((input) => input.key),
  );
  return z.record(z.string(), z.string()).superRefine((values, ctx) => {
    for (const [key, value] of Object.entries(values)) {
      if (!declared.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: "Unknown input key",
        });
        continue;
      }
      if (value.length > PROVIDER_INPUT_VALUE_MAX_LENGTH) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: "Value too long",
        });
      }
    }
    for (const key of urlKeys) {
      const value = values[key];
      // key 缺失或为空表示未提供，运行时会回退到定义中的 endpoint；若把空串当 URL 解析，空白表单会被误拒。
      if (value === undefined || value === "") continue;
      let url: URL;
      try {
        url = new URL(value);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: "Invalid URL",
        });
        continue;
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: "URL must use http or https",
        });
        continue;
      }
      if (url.username || url.password) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: "URL must not embed credentials",
        });
      }
    }
  });
}

/** 校验显式清空列表；每个 key 都必须由 provider 定义。 */
export function providerClearKeysSchema(def: { inputs: ProviderInputDef[] }) {
  const declared = declaredProviderInputKeys(def);
  return z.array(z.string()).superRefine((keys, ctx) => {
    for (const key of keys) {
      if (!declared.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: "Unknown input key",
        });
      }
    }
  });
}

/** 用户可设的连接并发上限；与个人定义的 `defaultConcurrency` 上限同值。 */
export const PROVIDER_CONCURRENCY_MAX = 64;

/** 连接并发覆盖值：正整数，null 表示清掉覆盖回到 provider 默认。 */
export const ProviderConcurrencyOverrideSchema = z
  .number()
  .int()
  .positive()
  .max(PROVIDER_CONCURRENCY_MAX)
  .nullable();

/**
 * 连接的生效并发：配置行覆盖 → provider 定义默认 → 1。调度池（`schedulerPolicy`）与设置页
 * 展示共用这一个口径，界面上看到的数就是调度器实际用的数。
 */
export function resolveEffectiveConcurrency(
  override: number | null | undefined,
  defaultConcurrency: number | null | undefined,
): { value: number; source: "personal" | "default" } {
  if (override != null) return { value: override, source: "personal" };
  return { value: defaultConcurrency ?? 1, source: "default" };
}

/** 用户级 provider 连接状态、凭证引用和模型启用配置。 */
export const ProviderConfigSchema = z.object({
  id: z.string(),
  providerId: z.string(),
  enabled: z.boolean().default(false),
  inputValues: z.record(z.string(), z.string()).prefault({}),
  /** 用户启用的模型名列表；按 modelName 匹配定义。 */
  enabledModels: z.array(z.string()).default([]),
  /** 并发覆盖值；null 表示沿用 provider 默认值。 */
  concurrency: z.number().int().positive().nullable().default(null),
  /** 每分钟请求数覆盖值，0 表示不限速；null 表示沿用默认值。 */
  rateLimitPerMin: z.number().int().nonnegative().nullable().default(null),
  /** 最近一次连接测试的 Unix 时间戳，单位毫秒；null 表示从未测试。 */
  lastTestAt: z.number().nullable().default(null),
  /** 最近一次连接测试是否成功；null 表示从未测试。 */
  lastTestOk: z.boolean().nullable().default(null),
});
/** 用户级连接记录：凭证值、启用的模型与限流覆盖。 */
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

/** 将能力槽位绑定到具体 provider 与模型。 */
const ModelBindingSchema = z.object({
  id: z.string(),
  /** null 表示全局绑定；非 null 时仅覆盖指定项目。 */
  projectId: z.string().nullable().default(null),
  kind: ModelKind,
  /** 能力槽位标识，例如 `script_writing`、`storyboard_image`。 */
  slot: z.string(),
  providerId: z.string(),
  modelName: z.string(),
});
/** 能力槽位绑定记录；`projectId` 为 null 时是全局绑定，非 null 只覆盖指定项目。 */
type ModelBinding = z.infer<typeof ModelBindingSchema>;

/** 已登记的 ComfyUI API workflow 文件；允许同一 provider 保存多个文件。 */
const ComfyApiFileSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  /** 此 workflow 处理的模型类别。 */
  kind: z.enum(["image", "video"]),
  /** 从 workflow 编辑器导出的 API 格式 JSON 原文。 */
  json: z.string(),
  /** 登记时间戳，单位毫秒。 */
  createdAt: z.number(),
});
/** 用户登记的 ComfyUI API workflow 文件；`json` 是导出原文，登记后不改写。 */
type ComfyApiFile = z.infer<typeof ComfyApiFileSchema>;

/**
 * 存储在 settings 表中的全局 Agent 编排配置。
 *
 * 主 Agent 使用项目或全局文本模型，不在这里重复配置；只有子 Agent 可单独指定模型，未指定时回退到主模型。
 */
export const AgentSettingsSchema = z.object({
  /** null 表示子 Agent 沿用主模型，不单独指定。 */
  subagentModel: z.string().nullable().default(null),
  /** 触发历史压缩的上下文估算阈值，单位 token。 */
  compressionThreshold: z.number().int().positive().default(80_000),
  /** 压缩时保留的最近消息条数。 */
  keepRecent: z.number().int().positive().default(8),
  /** 主动压缩前的空闲阈值，单位毫秒。 */
  idleAfterMs: z.number().int().positive().default(90_000),
  /** 单轮 Agent 执行最多允许的工具调用轮数。 */
  maxToolRounds: z.number().int().positive().default(24),
});
/** 全局编排配置；不含主 Agent 模型，只覆盖子 Agent、压缩阈值与工具轮数。 */
export type AgentSettings = z.infer<typeof AgentSettingsSchema>;
