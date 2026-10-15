/**
 * provider 连接分类、个人 provider 定义和路由错误的共享契约，供表单与服务端共同校验。
 *
 * 文中 D-xxx 均指 `docs/designs/2026-09-21-api-connections-design.md`。
 *
 * 表单和服务端共同依赖此处的三项规则，避免双方各自演化出不同解释：
 * 1. 稳定的连接类别（`text/image/video/tts`）及展示顺序；
 * 2. 每类允许使用的传输协议。自定义接口只能基于已有协议，不能执行任意 vendor API；
 * 3. 创建和更新请求体、长度上限以及路由返回的稳定错误码。
 *
 * 类别由模型声明的能力和传输协议矩阵推导，不按 vendor 名称或连接测试结果猜测（D-002）。
 */
import { z } from "zod";
import { ModelKind, VideoPromptFormat } from "./enums.js";
import {
  type Endpoints,
  type ModelDef,
  PROVIDER_INPUT_VALUE_MAX_LENGTH,
  type ProviderDef,
  ProviderDefSchema,
  TransportKind,
  providerClearKeysSchema,
  providerInputValuesSchema,
} from "./provider.js";

/** 连接类别的稳定 schema；取值与 `ModelKind` 一致。 */
export const ConnectionKind = z.enum(["text", "image", "video", "tts"]);
/** 连接类别的解析后类型。 */
export type ConnectionKind = z.infer<typeof ConnectionKind>;

/** 所有连接类别的展示顺序；值与 `ModelKind` 一致。 */
export const CONNECTION_KINDS = ["text", "image", "video", "tts"] as const;

/** 服务端生成的个人 provider id 前缀（D-006）。 */
export const PERSONAL_PROVIDER_ID_PREFIX = "personal_";

/**
 * 校验 URL 路径中的个人 provider id。拒绝服务端不可能生成的字符，避免无效值进入数据库查询；
 * 其他用户的 id 与无效 id 由上层统一返回 404。
 *
 * 接受范围比 `newId` 当前生成的十六进制更宽，以兼容曾保存的合法 id，避免 owner 无法访问自己的连接。
 */
export function isPersonalProviderId(providerId: string): boolean {
  return /^personal_[A-Za-z0-9_-]+$/.test(providerId);
}

/**
 * 各连接类别允许声明的协议，必须与 `@markartland/providers` 中实际存在的 adapter 对齐。
 *
 * `comfyui` 同时列在 image 和 video 下，使同一连接共享凭证提供两类能力（D-002）。
 */
export const CONNECTION_TRANSPORTS_BY_KIND: Record<ConnectionKind, readonly TransportKind[]> = {
  text: ["openai_compatible", "anthropic", "minimax"],
  image: ["openai_image", "generic_async_job", "comfyui"],
  video: [
    "generic_async_job",
    "comfyui",
    "seedance_ark",
    "minimax_video",
    "vidu_video",
    "dashscope_video",
  ],
  tts: ["generic_tts"],
};

/** 汇总给定类别允许的协议，保留首次出现顺序并去重。 */
export function transportsForKinds(kinds: readonly ConnectionKind[]): TransportKind[] {
  const out = new Set<TransportKind>();
  for (const kind of kinds)
    for (const transport of CONNECTION_TRANSPORTS_BY_KIND[kind]) out.add(transport);
  return [...out];
}

/** 判断协议是否允许服务指定类别。 */
export function transportAllowsKind(transport: TransportKind, kind: ConnectionKind): boolean {
  return CONNECTION_TRANSPORTS_BY_KIND[kind].includes(transport);
}

/**
 * 根据已声明模型和有效传输协议推导连接实际提供的类别；模型级协议优先于 provider 级协议。
 */
export function connectionKindsForDefinition(def: {
  transport: TransportKind;
  models: readonly { kind: ConnectionKind; transport?: TransportKind }[];
}): ConnectionKind[] {
  const out = new Set<ConnectionKind>();
  for (const model of def.models) {
    const effective = model.transport ?? def.transport;
    if (transportAllowsKind(effective, model.kind)) out.add(model.kind);
  }
  return CONNECTION_KINDS.filter((kind) => out.has(kind));
}

/** 判断定义是否包含指定类别且至少声明了一个可路由模型。 */
export function definitionOffersKind(
  def: {
    transport: TransportKind;
    models: readonly { kind: ConnectionKind; transport?: TransportKind }[];
  },
  kind: ConnectionKind,
): boolean {
  return connectionKindsForDefinition(def).includes(kind);
}

// ── D-008 值域 ─────────────────────────────────────────────────────────────

/** 连接名称去除首尾空白后的最短长度，单位字符。 */
export const CONNECTION_NAME_MIN_LENGTH = 1;
/** 连接名称去除首尾空白后的最大长度，单位字符。 */
export const CONNECTION_NAME_MAX_LENGTH = 80;
/** 连接描述的最大长度，单位字符。 */
export const CONNECTION_DESCRIPTION_MAX_LENGTH = 500;
/** modelName 和显示名称的最大长度，单位字符。 */
export const CONNECTION_MODEL_NAME_MAX_LENGTH = 200;
/** 每个个人连接最多可声明的模型数量。 */
export const CONNECTION_MAX_MODELS = 200;
/**
 * 单个模型可声明的上下文 / 输出 token 上限的宿主值域上界。
 *
 * 比 `TEXT_GENERATION_TOKEN_LIMIT` 宽得多：后者是宿主自身允许请求的上限，而模型真实能力可以更大
 * （Gemini 一类的百万级上下文）。这里只挡明显离谱的输入，不把模型能力截断成宿主上限——
 * 截断会让设置页显示一个假的「模型上限」。
 */
export const CONNECTION_MODEL_TOKEN_MAX = 10_000_000;
/** 单个 definition id 或模型引用的最大长度，单位字符。 */
export const CONNECTION_PROVIDER_ID_MAX_LENGTH = 128;

/** 连接路由返回的稳定错误码集合（D-008）。 */
export const CONNECTION_ERROR_CODES = [
  "unauthorized",
  "invalid_input",
  "unsupported_transport_kind",
  "unsupported_definition_version",
  "unknown_provider",
  "provider_in_use",
  "revision_conflict",
  "request_conflict",
  "missing_required_inputs",
  "not_configured",
  "invalid_kind",
  "provider_response_invalid",
] as const;
/** 连接路由返回的稳定错误码联合类型。 */
export type ConnectionErrorCode = (typeof CONNECTION_ERROR_CODES)[number];

/**
 * 拒绝 model id 中的控制字符，避免其污染日志、provider URL 或 ComfyUI 节点名；按码点检测，不在源码中放控制字节。
 */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** 按去除首尾空白后的长度做区间判断；名称类字段统一用它，避免全空白值蒙混通过。 */
function trimmedLengthBetween(value: string, min: number, max: number): boolean {
  const length = value.trim().length;
  return length >= min && length <= max;
}

/** 连接显示名称去除首尾空白后须为 1–80 个字符（D-008）。 */
export const ConnectionDisplayNameSchema = z
  .string()
  .refine(
    (value) => trimmedLengthBetween(value, CONNECTION_NAME_MIN_LENGTH, CONNECTION_NAME_MAX_LENGTH),
    {
      message: `Name must be ${CONNECTION_NAME_MIN_LENGTH}-${CONNECTION_NAME_MAX_LENGTH} characters`,
    },
  );

/** 自由描述最多 500 个字符，缺省为空串。 */
export const ConnectionDescriptionSchema = z
  .string()
  .max(CONNECTION_DESCRIPTION_MAX_LENGTH)
  .default("");

/** 至少包含一类且不得重复，解析后按稳定展示顺序排列。 */
export const ConnectionCapabilitiesSchema = z
  .array(ConnectionKind)
  .min(1)
  .superRefine((kinds, ctx) => {
    if (new Set(kinds).size !== kinds.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Capabilities must be unique" });
    }
  })
  .transform((kinds) => CONNECTION_KINDS.filter((kind) => kinds.includes(kind)));

/** 用户登记的模型标识；去除首尾空白后不能为空且不得含控制字符。 */
export const ConnectionModelNameSchema = z
  .string()
  .refine(
    (value) =>
      trimmedLengthBetween(value, 1, CONNECTION_MODEL_NAME_MAX_LENGTH) &&
      !hasControlCharacter(value),
    {
      message: `Model id must be 1-${CONNECTION_MODEL_NAME_MAX_LENGTH} characters without control characters`,
    },
  );

// ── D-008 表单请求体 ───────────────────────────────────────────────────────

/**
 * 用户手动登记的模型（D-003 第 3 步）。模型类别必须在连接声明范围内，所选协议也必须支持该类别。
 */
export const ManualConnectionModelSchema = z
  .object({
    kind: ConnectionKind,
    modelName: ConnectionModelNameSchema,
    /** 模型显示名称最多 200 个字符，缺省时使用 modelName。 */
    name: z.string().max(CONNECTION_MODEL_NAME_MAX_LENGTH).default(""),
    transport: TransportKind.optional(),
    /**
     * 仅视频模型使用。此值只选择本地已实现的提示词格式，不代表 provider 新增能力；未指定时采用首个格式。
     * 直接调用模型时由 `promptGeneration.resolveModel` 据此选择提示词结构。
     */
    promptFormat: VideoPromptFormat.optional(),
    /**
     * 仅文本模型使用：模型可接受的上下文 token 上限。省略表示「未声明」，由 `TextModelDefSchema`
     * 的默认值兜底；设置页输入模型名后自动拉取并回填，用户可改。
     */
    contextWindow: z.number().int().positive().max(CONNECTION_MODEL_TOKEN_MAX).optional(),
    /** 仅文本模型使用：单次响应允许生成的最大 token 数；省略语义同上。 */
    maxOutputTokens: z.number().int().positive().max(CONNECTION_MODEL_TOKEN_MAX).optional(),
  })
  .strict();
/** 通过手动模型 schema 校验后的定义。 */
export type ManualConnectionModel = z.infer<typeof ManualConnectionModelSchema>;

/**
 * POST /api/me/providers 的定义请求体（D-008）。严格拒绝未知字段，防止类别标签或夹带凭证被静默存储；
 * 此契约不接受颜色、价格或自由格式协议脚本。
 */
export const PersonalProviderDefinitionInputSchema = z
  .object({
    name: ConnectionDisplayNameSchema,
    description: ConnectionDescriptionSchema,
    /** 可多选；同一连接可提供多个类别。 */
    capabilities: ConnectionCapabilitiesSchema,
    /** provider 级默认协议；模型级覆盖可选。 */
    transport: TransportKind,
    endpoints: z
      .object({
        /** 提交路径最多 4096 个字符。 */
        submitPath: z.string().max(PROVIDER_INPUT_VALUE_MAX_LENGTH).default(""),
        /** 查询路径最多 4096 个字符。 */
        pollPath: z.string().max(PROVIDER_INPUT_VALUE_MAX_LENGTH).default(""),
        /** 认证头名称最多 200 个字符。 */
        authHeader: z.string().max(200).optional(),
        /** 认证头前缀最多 200 个字符。 */
        authPrefix: z.string().max(200).optional(),
      })
      .strict()
      .default({}),
    /** base URL 和 API key 之外的扩展输入，最多 16 个。 */
    inputs: z
      .array(
        z
          .object({
            /** 输入 key 长度为 1–64 个字符。 */
            key: z.string().min(1).max(64),
            /** 输入标签长度为 1–80 个字符。 */
            label: z.string().min(1).max(CONNECTION_NAME_MAX_LENGTH),
            type: z.enum(["text", "password", "url"]),
            required: z.boolean().default(true),
            /** 表单占位提示最多 200 个字符。 */
            placeholder: z.string().max(CONNECTION_MODEL_NAME_MAX_LENGTH).default(""),
          })
          .strict(),
      )
      .max(16)
      .default([]),
    /** 允许暂时没有模型，使未完成草稿可作为禁用连接保存。 */
    models: z.array(ManualConnectionModelSchema).max(CONNECTION_MAX_MODELS).default([]),
    /** 默认并发数为 1–64；省略时使用 provider schema 默认值。 */
    defaultConcurrency: z.number().int().positive().max(64).optional(),
    /** 每分钟请求数为 0–100000；0 表示不限速。 */
    defaultRateLimitPerMin: z.number().int().nonnegative().max(100_000).optional(),
  })
  .strict();
/** 通过个人 provider 定义 schema 校验后的请求输入。 */
export type PersonalProviderDefinitionInput = z.infer<typeof PersonalProviderDefinitionInputSchema>;

/**
 * 创建请求体（D-008）。`requestId` 是新建连接表单的 UUID 重试键：同键同内容返回原记录，同键不同内容报 `request_conflict`；它不是 provider id。
 */
export const CreatePersonalProviderBodySchema = z
  .object({
    requestId: z.string().uuid(),
    definition: PersonalProviderDefinitionInputSchema,
    inputValues: z.record(z.string()).default({}),
    enabled: z.boolean().default(false),
  })
  .strict();
/** 创建个人 provider 的请求体类型。 */
export type CreatePersonalProviderBody = z.infer<typeof CreatePersonalProviderBodySchema>;

/**
 * 更新请求体。类别只从 definition 读取，避免重复字段失同步。纯启用开关或清空凭证不修改定义，因此无需 expectedRevision；
 * 修改 definition 时必须携带 expectedRevision。
 */
export const UpdatePersonalProviderBodySchema = z
  .object({
    expectedRevision: z.number().int().positive().optional(),
    definition: PersonalProviderDefinitionInputSchema.optional(),
    enabled: z.boolean().optional(),
    inputValues: z.record(z.string()).optional(),
    clearKeys: z.array(z.string()).optional(),
    enabledModels: z.array(ConnectionModelNameSchema).max(CONNECTION_MAX_MODELS).optional(),
  })
  .strict();
/** 更新个人 provider 的请求体类型。 */
export type UpdatePersonalProviderBody = z.infer<typeof UpdatePersonalProviderBodySchema>;

// ── D-002 定义校验 ─────────────────────────────────────────────────────────

/** 连接定义校验失败时返回的错误码、消息和字段路径。 */
export type DefinitionValidationError =
  | { code: "invalid_input"; message: string; path: string[] }
  | { code: "unsupported_transport_kind"; message: string; path: string[] };

/** 构造 `invalid_input` 校验错误；`path` 指向调用方要标记的表单字段。 */
function invalid(message: string, path: string[]): DefinitionValidationError {
  return { code: "invalid_input", message, path };
}

/**
 * True when a submitted credential value is really a URL. Users routinely paste
 * the vendor's Base URL into the API Key field — and every vendor then answers
 * the SAME opaque 401, so the settings card shows an un-actionable "credentials
 * rejected" while the key itself was never the problem. Catching it at the
 * boundary lets us name the actual mistake.
 *
 * Deliberately narrow: only a leading `http(s)://` counts. Real keys are
 * `sk-…`, `ark-…`, or an opaque token, never a scheme, so there is no
 * plausible credential this could reject by accident.
 */
export function looksLikeUrl(value: string): boolean {
  return /^\s*https?:\/\//i.test(value);
}

/**
 * True when a configured Base URL already CONTAINS the transport's submit
 * path. Transports append `endpoints.submitPath` to the base URL, so a user who
 * pastes the full generation endpoint
 * (`https://ark.cn-beijing.volces.com/api/v3/images/generations`) into a
 * `/images/generations` provider ends up with a base whose tail is the request
 * path itself. Since 2026-10-08 the transports trim that duplicated tail
 * before each request (端点路径重复自愈), so the connection still works — this
 * check remains to tell the user their saved value reads like a full endpoint
 * URL and offer the cleaner base.
 */
export function baseUrlAlreadyContainsPath(baseUrl: string, submitPath: string): boolean {
  const path = submitPath.trim();
  if (!path || path === "/") return false;
  const normalizedBase = baseUrl.trim().replace(/\/+$/, "");
  const normalizedPath = path.replace(/\/+$/, "");
  return normalizedBase.toLowerCase().endsWith(normalizedPath.toLowerCase());
}

/**
 * Extract the origin + confirmed API base from a full endpoint URL, for the
 * advice shown when a user has pasted a complete generation path into the base
 * URL field: strip the known submit path back off so we can suggest the base
 * that would actually work.
 */
export function suggestBaseUrlFromFullEndpoint(baseUrl: string, submitPath: string): string | null {
  const path = submitPath.trim().replace(/\/+$/, "");
  if (!path || path === "/") return null;
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (!trimmed.toLowerCase().endsWith(path.toLowerCase())) return null;
  return trimmed.slice(0, trimmed.length - path.length).replace(/\/+$/, "");
}

/**
 * 校验普通 Zod 结构无法表达的跨字段约束，并返回供 `providerInputValuesSchema` 使用的输入定义。
 *
 * 此处强制：至少声明一个不重复的能力；默认协议至少能服务其中一类；每个模型类别已声明且协议合法；同类模型 id 不重复。
 * 每个声明能力都必须可通过默认协议或模型级覆盖到达。
 *
 * provider 级协议不必单独服务所有能力：一个凭证连接可通过模型级覆盖将文本和视频路由到不同 API。
 * 真正要求是每个已声明能力至少有一条可用路由，避免误拒绝合法多模态连接。
 */
export function validatePersonalProviderDefinition(
  input: PersonalProviderDefinitionInput,
): { ok: true; errors: [] } | { ok: false; errors: DefinitionValidationError[] } {
  const errors: DefinitionValidationError[] = [];
  const capabilities = input.capabilities;

  if (capabilities.length === 0) {
    errors.push(invalid("At least one capability is required", ["capabilities"]));
  }

  // 默认协议若一种已声明能力都不支持，连接没有任何可路由的请求。
  if (
    capabilities.length > 0 &&
    !capabilities.some((kind) => transportAllowsKind(input.transport, kind))
  ) {
    errors.push({
      code: "unsupported_transport_kind",
      message: `Transport ${input.transport} cannot serve any declared capability`,
      path: ["transport"],
    });
  }

  const declared = new Set(capabilities);
  const seenModels = new Set<string>();
  const reachable = new Set<ConnectionKind>();
  if (capabilities.some((kind) => transportAllowsKind(input.transport, kind))) {
    for (const kind of capabilities) {
      if (transportAllowsKind(input.transport, kind)) reachable.add(kind);
    }
  }

  input.models.forEach((model, index) => {
    if (!declared.has(model.kind)) {
      errors.push(
        invalid(`Model capability ${model.kind} is not among the declared capabilities`, [
          "models",
          String(index),
          "kind",
        ]),
      );
    }
    const effective = model.transport ?? input.transport;
    if (!transportAllowsKind(effective, model.kind)) {
      errors.push({
        code: "unsupported_transport_kind",
        message: `Transport ${effective} cannot serve ${model.kind}`,
        path: ["models", String(index), "transport"],
      });
    } else {
      reachable.add(model.kind);
    }
    const key = `${model.kind}:${model.modelName.trim()}`;
    if (seenModels.has(key)) {
      errors.push(
        invalid(`Duplicate model ${model.modelName} for ${model.kind}`, [
          "models",
          String(index),
          "modelName",
        ]),
      );
    }
    seenModels.add(key);
  });

  // 每个声明类别都必须可达，否则连接会展示无法服务的能力。
  for (const kind of capabilities) {
    if (reachable.has(kind)) continue;
    errors.push({
      code: "unsupported_transport_kind",
      message: `No model or provider protocol can serve the declared capability ${kind}`,
      path: ["models"],
    });
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, errors: [] };
}

/**
 * 生成个人定义的输入列表：固定先放 base URL 和 API key，再追加高级设置声明的字段。
 * API key 使用现有 `secrets.ts` 的加密、遮罩和显式清空流程，不另建凭证通道。
 */
export function personalProviderInputs(
  input: Pick<PersonalProviderDefinitionInput, "inputs">,
): ProviderDef["inputs"] {
  const declared: ProviderDef["inputs"] = [
    {
      key: "baseUrl",
      label: "Base URL",
      type: "url",
      required: true,
      placeholder: "",
      fixed: false,
    },
    {
      key: "apiKey",
      label: "API Key",
      type: "password",
      required: false,
      placeholder: "",
      fixed: false,
    },
  ];
  const taken = new Set(declared.map((entry) => entry.key));
  for (const extra of input.inputs) {
    if (taken.has(extra.key)) continue;
    taken.add(extra.key);
    // 个人定义的输入归用户配置所有；提交内容不能将字段标记为 fixed。
    declared.push({ ...extra, fixed: false });
  }
  return declared;
}

/**
 * 从用户提交构造完整的 `ProviderDef`。id 必须由服务端生成并带 `personal_` 前缀，避免覆盖内置 provider（D-005）。
 */
export function buildPersonalProviderDefinition(
  input: PersonalProviderDefinitionInput,
  id: string,
): ProviderDef {
  // 显式标注为 schema 的输入侧模型数组：否则 map 回调里的 `kind` 等字面量会被放宽成 string，
  // 与 ProviderDefSchema 的判别联合不匹配。
  const models: z.input<typeof ProviderDefSchema>["models"] = input.models.map((model) => {
    const transport = model.transport ? { transport: model.transport } : {};
    const name = model.name.trim() || model.modelName.trim();
    const modelName = model.modelName.trim();
    // schema 会补齐能力默认字段，因此这里只构造可通过 ProviderDefSchema 的最小对象。
    switch (model.kind) {
      case "text":
        // 长度是用户确认过（或从端点元数据回填）的真实能力值，必须显式透传：漏掉这两项就会
        // 落回 TextModelDefSchema 的 256k 默认值，把用户填的数字静默丢掉。
        return {
          kind: "text",
          name,
          modelName,
          ...transport,
          ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
          ...(model.maxOutputTokens === undefined
            ? {}
            : { maxOutputTokens: model.maxOutputTokens }),
        };
      case "image":
        return { kind: "image", name, modelName, ...transport };
      case "video":
        return {
          kind: "video",
          name,
          modelName,
          promptFormat: model.promptFormat ?? VideoPromptFormat.options[0],
          ...transport,
        };
      case "tts":
        return { kind: "tts", name, modelName, ...transport };
    }
  });
  const defaults = personalProviderEndpointDefaults(input.transport, input.capabilities[0]);
  const definition: z.input<typeof ProviderDefSchema> = {
    id,
    version: "1.0",
    name: input.name.trim(),
    description: input.description.trim(),
    transport: input.transport,
    inputs: personalProviderInputs(input),
    endpoints: {
      baseUrl: "",
      submitPath: input.endpoints.submitPath,
      pollPath: input.endpoints.pollPath,
      authHeader: input.endpoints.authHeader ?? defaults.authHeader,
      authPrefix: input.endpoints.authPrefix ?? defaults.authPrefix,
    },
    models,
    ...(input.defaultConcurrency === undefined
      ? {}
      : { defaultConcurrency: input.defaultConcurrency }),
    ...(input.defaultRateLimitPerMin === undefined
      ? {}
      : { defaultRateLimitPerMin: input.defaultRateLimitPerMin }),
  };
  return withPersonalProviderEndpointDefaults(
    ProviderDefSchema.parse(definition),
    input.capabilities[0],
  );
}

/** 个人接入的默认路径相对于 API Base URL；同一份配置供表单、保存和旧定义读取使用。 */
export function personalProviderEndpointDefaults(
  transport: TransportKind,
  kind: ConnectionKind = "text",
): PersonalEndpointOverrides {
  const auth = {
    authHeader: "Authorization",
    authPrefix: transport === "vidu_video" ? "Token " : "Bearer ",
  };
  switch (transport) {
    case "openai_image":
      return { submitPath: "/images/generations", pollPath: "", ...auth };
    case "generic_tts":
      return { submitPath: "/audio/speech", pollPath: "", ...auth };
    case "generic_async_job": {
      const resource = kind === "video" ? "videos" : "images";
      return {
        submitPath: `/${resource}/generations`,
        pollPath: `/${resource}/tasks/{id}`,
        ...auth,
      };
    }
    case "comfyui":
      return { submitPath: "/prompt", pollPath: "/history/{id}", ...auth };
    default:
      return { submitPath: "", pollPath: "", ...auth };
  }
}

/** 方舟 Coding Plan 是独立的文字服务入口，媒体接入必须使用对应服务地址和授权。 */
export function isCodingPlanMediaUrl(baseUrl: string, kind: ConnectionKind): boolean {
  if (kind === "text") return false;
  try {
    const url = new URL(baseUrl);
    return (
      url.hostname === "ark.cn-beijing.volces.com" && /^\/api\/coding(?:\/|$)/.test(url.pathname)
    );
  } catch {
    return false;
  }
}

/** 只补缺失媒体路径，不写库、不覆盖显式配置；模型级协议覆盖获得自己的默认路径。 */
export function withPersonalProviderEndpointDefaults(
  def: ProviderDef,
  fallbackKind: ConnectionKind = "text",
): ProviderDef {
  const primaryKind =
    def.models.find((model) => (model.transport ?? def.transport) === def.transport)?.kind ??
    fallbackKind;
  const defaults = personalProviderEndpointDefaults(def.transport, primaryKind);
  const endpoints = {
    ...def.endpoints,
    submitPath: def.endpoints.submitPath.trim() || defaults.submitPath,
    pollPath: def.endpoints.pollPath.trim() || defaults.pollPath,
  };
  const models = def.models.map((model) => {
    const transport = model.transport ?? def.transport;
    if (transport === def.transport && model.kind === primaryKind) return model;
    const own = personalProviderEndpointDefaults(transport, model.kind);
    const inherited = transport === def.transport ? def.endpoints : own;
    return {
      ...model,
      endpoints: {
        submitPath: inherited.submitPath.trim() || own.submitPath,
        pollPath: inherited.pollPath.trim() || own.pollPath,
        authHeader: def.endpoints.authHeader,
        authPrefix: transport === "vidu_video" ? own.authPrefix : def.endpoints.authPrefix,
        ...model.endpoints,
      },
    };
  });
  return { ...def, endpoints, models };
}

/** 输入值与清空 key 校验共用的 provider 能力摘要。 */
export interface PersonalProviderValidationProfile {
  inputs: ProviderDef["inputs"];
  models: readonly { kind: ConnectionKind; modelName: string }[];
}

/**
 * 按定义声明的 key 校验输入值；base URL 必须是 HTTP(S) URL，输入值受统一长度上限约束。
 */
export function validatePersonalProviderInputValues(
  profile: PersonalProviderValidationProfile,
  values: Record<string, string>,
): { ok: true } | { ok: false; error: z.ZodError } {
  const parsed = providerInputValuesSchema(profile).safeParse(values);
  return parsed.success ? { ok: true } : { ok: false, error: parsed.error };
}

/** 校验显式清空列表中的 key 是否都由定义声明。 */
export function validatePersonalProviderClearKeys(
  profile: PersonalProviderValidationProfile,
  clearKeys: readonly string[],
): { ok: true } | { ok: false; error: z.ZodError } {
  const parsed = providerClearKeysSchema(profile).safeParse(clearKeys);
  return parsed.success ? { ok: true } : { ok: false, error: parsed.error };
}

/** A mistake in submitted input values that a field-level schema cannot name. */
export type ConnectionInputAdvice = {
  /** The input the advice is about (`baseUrl`, `apiKey`, …). */
  key: string;
  /** Machine-readable reason so the UI can pick an icon/copy variant. */
  reason: "api_key_is_url" | "base_url_repeats_submit_path";
  /** Plain-language, actionable message for the user. */
  message: string;
  /** A corrected value we can offer as a one-click fix, when we can derive one. */
  suggestion?: string;
};

/**
 * Catches the two input mistakes that produce a MISLEADING connection state —
 * a vendor 401/404 that looks like the provider being down but is really a
 * mis-filled field. Returning advice (rather than rejecting outright) lets the
 * settings card explain the mistake and, where possible, offer the corrected
 * value. Since the 2026-10-08 transport self-heal, the duplicated-submit-path
 * advice no longer describes an outage; it names a saved value that will be
 * trimmed at request time and suggests the cleaner base.
 *
 * These are warnings, not hard errors: a legitimate opaque credential could in
 * principle start with `http`, and a vendor could in principle serve its
 * generation route directly at a base URL with no path appended. Blocking the
 * save would make such a provider unconfigurable; naming the suspicion does not.
 */
export function auditConnectionInputValues(
  definition:
    | Pick<PersonalProviderDefinitionInput, "endpoints">
    | { endpoints: { submitPath: string } },
  values: Record<string, string>,
): ConnectionInputAdvice[] {
  const advice: ConnectionInputAdvice[] = [];

  const apiKey = values.apiKey?.trim();
  if (apiKey && looksLikeUrl(apiKey)) {
    advice.push({
      key: "apiKey",
      reason: "api_key_is_url",
      message:
        'This looks like a URL, not an API key. The API key field expects the credential the vendor issued (e.g. an `ark-…` or `sk-…` value), not the endpoint address — a URL here is why the provider answers "API key format is incorrect".',
    });
  }

  const baseUrl = values.baseUrl?.trim();
  const submitPath = definition.endpoints?.submitPath ?? "";
  if (baseUrl && baseUrlAlreadyContainsPath(baseUrl, submitPath)) {
    const suggestion = suggestBaseUrlFromFullEndpoint(baseUrl, submitPath);
    advice.push({
      key: "baseUrl",
      reason: "base_url_repeats_submit_path",
      // 请求面已自动剥重（docs/designs/2026-10-08-端点路径重复自愈.md），文案如实说明
      // 连接仍可用，只建议把保存值整理成不带请求路径的 Base URL。
      message: `This Base URL already ends with the request path \`${submitPath}\`. The duplicated path is trimmed automatically before each request, so the connection works — but the saved value reads like a full endpoint URL. Suggested Base URL: \`${suggestion ?? baseUrl}\`.`,
      ...(suggestion ? { suggestion } : {}),
    });
  }

  return advice;
}

// ── D-002 模型名称冲突规则 ─────────────────────────────────────────────────

/** 已存在的个人模型引用，用于检查跨连接的类别歧义。 */
export interface ExistingPersonalModelRef {
  providerId: string;
  kind: ConnectionKind;
  modelName: string;
}

/**
 * 按 D-002，单个用户的不同个人连接不能把同名 modelName 分配给不同类别，否则旧 enabledModels 仅凭名称无法确定目标。
 * 同一连接可在不同类别复用名称，因为路由还包含 provider id 和 kind；内置定义不属于用户范围，不参与检查。
 */
export function conflictingPersonalModelRefs(
  candidate: { providerId: string; models: readonly { kind: ConnectionKind; modelName: string }[] },
  existing: readonly ExistingPersonalModelRef[],
): ExistingPersonalModelRef[] {
  const out: ExistingPersonalModelRef[] = [];
  for (const model of candidate.models) {
    const modelName = model.modelName.trim();
    for (const row of existing) {
      if (row.providerId === candidate.providerId) continue;
      if (row.modelName !== modelName) continue;
      if (row.kind === model.kind) continue;
      out.push(row);
    }
  }
  return out;
}

// ── 端点辅助 ────────────────────────────────────────────────────────────────

/** 个人定义可在传输策略上覆盖的 endpoint 字段。 */
export type PersonalEndpointOverrides = Pick<
  Endpoints,
  "submitPath" | "pollPath" | "authHeader" | "authPrefix"
>;

/** 将连接类别解析为相同值域的 ModelKind。 */
export function connectionKindToModelKind(kind: ConnectionKind): ModelKind {
  return ModelKind.parse(kind);
}

/** 手动添加模型草稿时使用的模型数上限。 */
export const CONNECTION_DRAFT_ENABLED_MODELS_LIMIT = CONNECTION_MAX_MODELS;
