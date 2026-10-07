import type { PersonalEndpointOverrides, TransportKind } from "@markartland/shared";

/**
 * 文本连接的「API 格式」预设（设置 → API 连接 → 连接信息里的那一个下拉）。
 *
 * 为什么需要这一层：用户手里只有「这家服务说的是哪套文本 API」这一个事实，而 `endpoints` 里存的是
 * 「密钥怎么放进请求头」这个更底层的事实。两个可选格式的差别正好就在鉴权上——OpenAI 系的
 * Chat Completions 发 `Authorization: Bearer <key>`，Anthropic Messages 发 `x-api-key: <key>`
 * 且没有前缀。把这两个字段直接摆给用户，等于让用户自己去查厂商文档；给成格式下拉，选一次就够。
 *
 * 边界：本模块只做「格式 ↔ 认证头/前缀」的换算，**不碰 `submitPath`**。文本连接的提交路径本来就是空的
 * （路径由接入协议决定），而同一个 provider 的图片/视频模型会继承 provider 级端点，在那里写一个
 * 文本路径会把它们打到错误端点上。
 *
 * 落库的仍然只有 `endpoints` 的认证头/前缀——格式是它们的读法，不是第四个字段，所以没有迁移。
 */

/** 三种格式的稳定取值；顺序即下拉顺序。 */
export const API_FORMATS = ["chat_completions", "responses", "anthropic_messages"] as const;

export type ApiFormat = (typeof API_FORMATS)[number];

interface ApiFormatPreset {
  /** 承载密钥的请求头名；Anthropic 系是 `x-api-key`，OpenAI 系是 `Authorization`。 */
  authHeader: string;
  authPrefix: string;
  /**
   * 能真正发这种请求的接入协议；`null` = 仓库里还没有对应适配器。
   * 这一项只用于把没有实现的格式在 UI 上禁掉，避免用户选中一个发不出去的格式。
   */
  transport: TransportKind | null;
}

export const API_FORMAT_PRESETS: Record<ApiFormat, ApiFormatPreset> = {
  chat_completions: {
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    transport: "openai_compatible",
  },
  responses: {
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    // Responses 的请求体与 Chat Completions 不同（`input` 而非 `messages`），
    // 靠 `@ai-sdk/openai-compatible` 发不出去，所以这里如实留空。
    transport: null,
  },
  anthropic_messages: {
    authHeader: "x-api-key",
    authPrefix: "",
    transport: "anthropic",
  },
};

/** Anthropic 系的鉴权头；其余一律按 OpenAI 系的 `Authorization` 处理。 */
const ANTHROPIC_AUTH_HEADER = "x-api-key";

/**
 * 从已保存的端点读出当前格式。
 *
 * 判据是**认证头**而不是路径：路径由接入协议决定、文本连接里根本不存（`submitPath` 为空），
 * 而两个可选格式的差别正好就是鉴权头——`x-api-key` 只可能来自 Anthropic 系。
 * 于是老连接（默认 `Authorization` + `Bearer `）天然读成 Chat Completions，不需要任何迁移。
 */
export function apiFormatOf(endpoints: PersonalEndpointOverrides): ApiFormat {
  const header = (endpoints.authHeader ?? "").trim().toLowerCase();
  return header === ANTHROPIC_AUTH_HEADER ? "anthropic_messages" : "chat_completions";
}

/**
 * 应用一个格式：只改写认证头与前缀。
 *
 * 前缀里的尾随空格是有意义的（`Bearer ` 会原样拼进请求头），所以取值一律照抄预设，不做 trim。
 */
export function applyApiFormat(
  format: ApiFormat,
  endpoints: PersonalEndpointOverrides,
): PersonalEndpointOverrides {
  const preset = API_FORMAT_PRESETS[format];
  return { ...endpoints, authHeader: preset.authHeader, authPrefix: preset.authPrefix };
}
