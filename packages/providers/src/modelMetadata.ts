/**
 * 模型元数据解析：把一个模型 id 解析成它的「上下文长度」与「单次输出上限」。
 *
 * 数据通道：provider `/models` 列表 → `parseListingMetadata` → 本模块 → `resolveModelMetadata`
 * → `/api/me/providers/{id}/models?metadata=` → 设置页的添加/编辑模型表单 → 模型定义的
 * `contextWindow` / `maxOutputTokens`。
 *
 * 两级来源，按可信度排序：
 *   1. `remote` —— 端点自己通报的元数据。这是唯一的一手事实：vLLM 给 `max_model_len`，
 *      OpenRouter 给 `context_length` 与 `top_provider.max_completion_tokens`，llama.cpp 给 `n_ctx`。
 *      实测本机 vLLM 网关（`…:8400/v1/models`）就带 `max_model_len`。
 *   2. `catalog` —— 端点没通报时按模型 id 匹配已知厂商家族（`MODEL_METADATA_CATALOG`）。
 *      这是**推断**，会随厂商改版过期，所以调用方必须把来源标给用户并允许改。
 *
 * 两级都拿不到就返回 `unknown` 与两个 null，**绝不**回填一个默认值冒充事实：那个数字会被用户当成
 * 模型真实能力存进定义，进而改变生成时的输出上限（`llm.ts` 按 `maxOutputTokens` 发请求）。
 *
 * 边界：只发一次 GET，不重试、不写缓存、不落库。超时、非 2xx、响应畸形、模型不在列表里，全部降级
 * 到下一级来源而不是抛错——「查不到元数据」不能挡用户添加模型。
 */

import type { ProviderConfig, ProviderDef } from "@markartland/shared";
import { providerModelListingUrl } from "./baseUrl.js";
import { providerAuthHeaders } from "./modelDiscovery.js";

/** 元数据的来源，界面据此决定是否标注「推断」。 */
export type ModelMetadataSource = "remote" | "catalog" | "unknown";

/** 一次元数据解析的结果；`null` 表示该维度没有可靠值，界面留空让用户填。 */
export interface ResolvedModelMetadata {
  contextWindow: number | null;
  maxOutputTokens: number | null;
  /** `remote` = 端点通报；`catalog` = 按模型名推断；`unknown` = 都没拿到。 */
  source: ModelMetadataSource;
}

/**
 * 上下文长度的候选键，按可信度从高到低。同名概念各家的叫法不同，全部收在这里而不是逐 vendor 分支：
 * 一条列表条目通常只带其中一个。
 */
const CONTEXT_KEYS = [
  "context_length", // OpenRouter
  "context_window",
  "max_model_len", // vLLM
  "max_context_length",
  "max_context_tokens",
  "max_position_embeddings", // HuggingFace config
  "n_ctx", // llama.cpp
] as const;

/** 单次输出上限的候选键，按可信度从高到低。 */
const OUTPUT_KEYS = [
  "max_completion_tokens",
  "max_output_tokens",
  "max_tokens",
  "max_new_tokens",
  "n_predict", // llama.cpp
] as const;

/**
 * 厂商家族推断表。`pattern` 按数组顺序取第一个命中，所以更具体的型号必须排在它所属的家族前面
 * （`gpt-4.1` 在 `gpt-4` 之前）。
 *
 * 数值取自各厂商官方模型页与 API 文档，核对于 2026-10-07，是**快照不是契约**：厂商调整上限后这里
 * 会过期，而端点通报的 `remote` 值永远优先于本表。改动前先想清楚——这张表只在端点不通报元数据时
 * 生效（DeepSeek、Kimi 一类官方端点与只回 id 的聚合/中转站都是这种情况）。
 *
 * 三条维护规则，改动前先读：
 *   1. **窗口不随代递增**。同一族的相邻代常常差好几倍（GLM 4.5 是 128K、4.6/4.7 是 200K、5.0/5.1
 *      仍是 200K、5.2 起才到 1M；Claude 4.5 是 200K、4.6 起是 1M），所以一族一条兜底必然填错某一代。
 *      一律按「具体代 → 代内家族 → 家族兜底」三级排，兜底留最小的那一档。
 *   2. **两个维度的代价不对称**。`maxOutputTokens` 会作为请求的 `max_tokens` 发出去，取大了会被端点
 *      拒绝（宿主有上下文拒绝恢复，但要白跑一轮）；`contextWindow` 目前只用于设置页显示。所以来源
 *      冲突时**往小取**：宁可少报能力，也不报出一个模型没有的能力。
 *   3. **只覆盖文本模型**。视觉型号（GLM-4.6V、Qwen-VL 一类）的窗口与输出各不同，而 `?metadata=`
 *      分支由前端限定在 `kind === "text"` 时调用，不在本表的服务范围内。
 */
export const MODEL_METADATA_CATALOG: readonly {
  pattern: RegExp;
  contextWindow: number;
  maxOutputTokens: number;
}[] = [
  // —— OpenAI ——：5.x 起旗舰的窗口是 400K，5.4 起扩到 1.05M，但同代的 mini/nano 仍停在 400K。
  { pattern: /gpt-(5|6).*(mini|nano)/, contextWindow: 400_000, maxOutputTokens: 128_000 },
  { pattern: /gpt-(5\.[4-9]|6)/, contextWindow: 1_050_000, maxOutputTokens: 128_000 },
  { pattern: /gpt-5/, contextWindow: 400_000, maxOutputTokens: 128_000 },
  { pattern: /gpt-4\.1/, contextWindow: 1_047_576, maxOutputTokens: 32_768 },
  { pattern: /gpt-4o/, contextWindow: 128_000, maxOutputTokens: 16_384 },
  { pattern: /gpt-4/, contextWindow: 128_000, maxOutputTokens: 8_192 },
  // —— Anthropic ——：4.6 起（含 5 系）是 1M / 128K，4.5 与 Haiku 仍是 200K / 64K。
  {
    pattern: /claude-(opus|sonnet)-4[.-][6-9]|claude-(opus|sonnet)-5|claude-(fable|mythos)/,
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
  },
  { pattern: /claude/, contextWindow: 200_000, maxOutputTokens: 64_000 },
  // —— Google ——：Gemini 全系 1M / 64K；Gemma 4 的窗口是 25.6 万，Gemma 3 是 128K。
  { pattern: /gemini/, contextWindow: 1_048_576, maxOutputTokens: 65_536 },
  { pattern: /gemma-4/, contextWindow: 262_144, maxOutputTokens: 32_768 },
  { pattern: /gemma/, contextWindow: 131_072, maxOutputTokens: 8_192 },
  // —— DeepSeek ——：V4 起是 1M / 384K，V3 与 R1 是 128K。
  { pattern: /deepseek-v4|deepseek-flash/, contextWindow: 1_000_000, maxOutputTokens: 384_000 },
  { pattern: /deepseek/, contextWindow: 128_000, maxOutputTokens: 65_536 },
  // —— Moonshot / Kimi ——：K3 是 1M，K2 系是 256K。
  { pattern: /(kimi|moonshot).*k3/, contextWindow: 1_048_576, maxOutputTokens: 1_048_576 },
  { pattern: /(kimi|moonshot)/, contextWindow: 262_144, maxOutputTokens: 262_144 },
  // —— Alibaba / Qwen ——：3.5 起的 max/plus/flash 与 qwen-plus/qwen-flash 是 1M，其余多为 256K。
  { pattern: /qwen3\.[5-9]|qwen-(plus|flash)/, contextWindow: 1_000_000, maxOutputTokens: 65_536 },
  { pattern: /qwen/, contextWindow: 262_144, maxOutputTokens: 65_536 },
  // —— Zhipu / GLM ——：见维护规则 1 的例子；GLM-4-Long 是 1M 窗口配 4K 输出。
  { pattern: /glm-5\.[2-9]/, contextWindow: 1_000_000, maxOutputTokens: 128_000 },
  { pattern: /glm-4-long/, contextWindow: 1_000_000, maxOutputTokens: 4_096 },
  { pattern: /glm-(5|4\.7|4\.6)/, contextWindow: 200_000, maxOutputTokens: 128_000 },
  { pattern: /glm-4\.5/, contextWindow: 128_000, maxOutputTokens: 96_000 },
  { pattern: /glm/, contextWindow: 128_000, maxOutputTokens: 16_384 },
  // —— MiniMax ——：M3 是 1M / 512K，M2 系是 200K / 128K。
  { pattern: /minimax.*m3/, contextWindow: 1_000_000, maxOutputTokens: 512_000 },
  { pattern: /minimax/, contextWindow: 204_800, maxOutputTokens: 131_072 },
  // —— xAI ——：4.5 起是 500K，4.2/4.3 是 1M 窗口但只放 30K 输出。
  { pattern: /grok-(4\.[5-9]|5)/, contextWindow: 500_000, maxOutputTokens: 500_000 },
  { pattern: /grok-4\.(2|3)/, contextWindow: 1_000_000, maxOutputTokens: 30_000 },
  { pattern: /grok/, contextWindow: 131_072, maxOutputTokens: 16_384 },
  // —— Mistral ——：Large 4 是 512K，Large/Medium/Small/Devstral 一代是 256K。
  { pattern: /mistral-large-4/, contextWindow: 524_288, maxOutputTokens: 262_144 },
  {
    pattern: /(mistral-large|magistral|mistral-medium|mistral-small|ministral|codestral|devstral)/,
    contextWindow: 262_144,
    maxOutputTokens: 262_144,
  },
  { pattern: /(mixtral|mistral)/, contextWindow: 32_768, maxOutputTokens: 8_192 },
  // —— Meta ——：Maverick 是 1M，Scout 的部署窗口各家不同（Azure 只给 128K），兜底取 128K。
  { pattern: /llama-4-maverick/, contextWindow: 1_000_000, maxOutputTokens: 16_384 },
  { pattern: /llama/, contextWindow: 131_072, maxOutputTokens: 8_192 },
];

/** 读一个正整数 token 值；数字字符串也接受（有的网关把数值序列化成字符串），其余一律当没读到。 */
function positiveInt(value: unknown): number | null {
  const numeric =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number(value.trim())
        : Number.NaN;
  if (!Number.isFinite(numeric)) return null;
  const rounded = Math.trunc(numeric);
  return rounded > 0 ? rounded : null;
}

/** 按给定优先级取第一个能读到的正整数值；一个都读不到返回 null。 */
function firstTokenCount(record: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const value = positiveInt(record[key]);
    if (value !== null) return value;
  }
  return null;
}

/**
 * 从 `/models` 列表的一条条目里读长度元数据。
 *
 * OpenRouter 把两项都塞在嵌套的 `top_provider` 里，所以顶层读不到时再读一层；其余网关都是平铺字段。
 * 只认数值型正数：厂商偶尔返回 `null` 或 `"unknown"`，那表示「没通报」，不是「0」。
 */
export function parseListingMetadata(entry: unknown): {
  contextWindow: number | null;
  maxOutputTokens: number | null;
} {
  if (!entry || typeof entry !== "object") return { contextWindow: null, maxOutputTokens: null };
  const record = entry as Record<string, unknown>;
  const top = record.top_provider;
  const topRecord = top && typeof top === "object" ? (top as Record<string, unknown>) : null;
  return {
    contextWindow:
      firstTokenCount(record, CONTEXT_KEYS) ??
      (topRecord ? firstTokenCount(topRecord, ["context_length", "context_window"]) : null),
    maxOutputTokens:
      firstTokenCount(record, OUTPUT_KEYS) ??
      (topRecord
        ? firstTokenCount(topRecord, ["max_completion_tokens", "max_output_tokens"])
        : null),
  };
}

/** 按模型 id 匹配厂商家族；没有命中返回 null。大小写不敏感，只做子串匹配，不做模糊猜测。 */
export function lookupFamilyMetadata(modelName: string): {
  contextWindow: number;
  maxOutputTokens: number;
} | null {
  const id = modelName.trim().toLowerCase();
  if (!id) return null;
  for (const entry of MODEL_METADATA_CATALOG) {
    if (entry.pattern.test(id)) {
      return { contextWindow: entry.contextWindow, maxOutputTokens: entry.maxOutputTokens };
    }
  }
  return null;
}

/**
 * 从端点列表里找目标模型那条条目并读它的元数据；任何失败都返回 null 让调用方降级。
 *
 * `fetchFn` 让调用方注入受策略约束的 `fetch`（路由传 `providerPolicyFetch`）。
 */
async function readListingMetadata(
  def: ProviderDef,
  config: ProviderConfig | null | undefined,
  listingUrl: string,
  target: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<{ contextWindow: number | null; maxOutputTokens: number | null } | null> {
  try {
    const response = await fetchFn(listingUrl, {
      headers: providerAuthHeaders(def, config),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { data?: unknown };
    if (!Array.isArray(body?.data)) return null;
    const entry = body.data.find(
      (item) =>
        item !== null &&
        typeof item === "object" &&
        typeof (item as { id?: unknown }).id === "string" &&
        (item as { id: string }).id.trim() === target,
    );
    if (!entry) return null;
    const parsed = parseListingMetadata(entry);
    return parsed.contextWindow === null && parsed.maxOutputTokens === null ? null : parsed;
  } catch {
    // 超时、连接失败、响应不是 JSON：都只是「这一级没结果」，不是错误。
    return null;
  }
}

/**
 * 解析一个模型 id 的上下文长度与输出上限。
 *
 * 先问端点（`remote`），端点不通报再按模型名推断（`catalog`），都不行返回 `unknown`。
 * 端点通报里只有一个维度有值时，**不**用推断值去补另一个维度：混来源会让用户无法判断哪个数字可信。
 * 协议没有模型列表（`generic_async_job` 一类）时直接跳到推断。
 */
export async function resolveModelMetadata(
  def: ProviderDef,
  config: ProviderConfig | null | undefined,
  modelName: string,
  fetchFn: typeof fetch = fetch,
  timeoutMs = 10_000,
): Promise<ResolvedModelMetadata> {
  const target = modelName.trim();
  if (!target) return { contextWindow: null, maxOutputTokens: null, source: "unknown" };

  const listingUrl = providerModelListingUrl(def, config);
  if (listingUrl) {
    const remote = await readListingMetadata(def, config, listingUrl, target, fetchFn, timeoutMs);
    if (remote) return { ...remote, source: "remote" };
  }

  const family = lookupFamilyMetadata(target);
  if (family) return { ...family, source: "catalog" };

  return { contextWindow: null, maxOutputTokens: null, source: "unknown" };
}
