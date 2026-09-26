/**
 * 文本与图片/视频/TTS 的价目表和费用估算，金额单位一律 USD。
 *
 * 计费口径：`promptTokens` 已含 cache-read token，套输入价之前要先减掉；cache-write token 不计入
 * `promptTokens`，单独按写入价计。查不到价目表的模型返回 `costUsd: null`（`costSource` 为
 * `unknown`），不猜价，调用方按「未知」处理而不是当成 0。
 *
 * 金额不取整，按浮点美元返回；`apps/web/src/lib/server/usage.ts` 原样落库，格式化留给展示层。
 */

/**
 * 一次 LLM 调用的 token 用量，字段都是整数计数。
 * 本仓库的计费口径假定 `promptTokens` 已含缓存命中量，所以 `cacheReadTokens` 是它的子集。
 */
export interface TextUsage {
  /** 提示词 token 数，已含 cache-read 部分。 */
  promptTokens: number;
  /** 生成 token 数。 */
  completionTokens: number;
  /** 其中命中缓存的读取 token 数；缺省按 0 处理。 */
  cacheReadTokens?: number;
  /** 缓存写入 token 数，额外计费；缺省按 0 处理。 */
  cacheWriteTokens?: number;
}

/**
 * 费用估算结果。`costUsd: null` 表示价目表里没有这个模型，不是 0 元；
 * `costSource` 让调用方区分「已计价」与「未知」。
 */
export interface CostEstimate {
  /** 估算金额，单位 USD；`null` = 价目表未收录该模型。 */
  costUsd: number | null;
  /** `price` = 命中价目表，`unknown` = 未命中。 */
  costSource: "price" | "unknown";
}

/** 文本模型四档单价，单位都是 USD / 百万 token。 */
interface TextRates {
  /** 输入价，未命中缓存的 token。 */
  input: number;
  /** 输出价。 */
  output: number;
  /** 缓存读取价。 */
  cacheRead: number;
  /** 缓存写入价。 */
  cacheWrite: number;
}

/** 文本模型价目表，键是 `normalizeTextModel` 归一化后的名字。 */
const TEXT_PRICING: Record<string, TextRates> = {
  // DeepSeek V3.2 统一价（chat 与 reasoner 同价）
  "deepseek-chat": { input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0.28 },
  "deepseek-reasoner": { input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0.28 },
  // Anthropic 两档
  "claude-sonnet-4-6": { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-haiku-4-5-20251001": { input: 1.0, output: 5.0, cacheRead: 0.1, cacheWrite: 1.25 },
  // Moonshot Kimi 一档
  "kimi-k2-0905-preview": { input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0.6 },
  // 本地模型不收费
  "local-model": { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

/**
 * 把模型名归一成价目表键，容忍版本后缀。命中不了时返回 `null`。
 *
 * 名字先转小写去空白；完全相等优先；否则允许两个方向的版本后缀匹配
 * （`deepseek-chat-v3.2` 与 `deepseek-chat`），但短的一侧要够长（≥8 字符），
 * 避免空串或单个字母匹配到键。
 */
function normalizeTextModel(model: string): string | null {
  const m = model.toLowerCase().trim();
  if (!m) return null;
  if (m in TEXT_PRICING) return m;
  for (const key of Object.keys(TEXT_PRICING)) {
    // 两个方向的版本后缀都容忍；短的一侧必须有足够长度，别让空串或单个 `c` 命中。
    if (m.startsWith(key) || (m.length >= 8 && key.startsWith(m))) return key;
  }
  // 兜底：名字里含 deepseek 就归类为 chat／reasoner（带 `reason` 的算 reasoner）。
  if (m.includes("deepseek")) return m.includes("reason") ? "deepseek-reasoner" : "deepseek-chat";
  return null;
}

/**
 * 估算一次文本调用的费用，金额单位 USD。
 *
 * `promptTokens` 里含 cache-read，先减掉再套输入价；减完夹到 0，避免回执里
 * `cacheReadTokens` 大于 `promptTokens` 时算出负的输入费。四个分项各自除以 1_000_000，
 * 因为价目表是百万 token 单价。查不到模型返回 `costUsd: null`。
 */
export function estimateTextCost(model: string, usage: TextUsage): CostEstimate {
  const key = normalizeTextModel(model);
  const rates = key ? TEXT_PRICING[key] : undefined;
  if (!rates) return { costUsd: null, costSource: "unknown" };

  const cacheRead = usage.cacheReadTokens ?? 0;
  const cacheWrite = usage.cacheWriteTokens ?? 0;
  // promptTokens 含 cache-read，cache-write 是额外部分。
  const regularInput = Math.max(0, usage.promptTokens - cacheRead);

  const costUsd =
    (regularInput / 1_000_000) * rates.input +
    (usage.completionTokens / 1_000_000) * rates.output +
    (cacheRead / 1_000_000) * rates.cacheRead +
    (cacheWrite / 1_000_000) * rates.cacheWrite;
  return { costUsd, costSource: "price" };
}

/**
 * 非 token 服务的单位价目表：USD / 单位。
 *
 * image 按张、video 按秒；tts 一档标「每 1K 字符」，但下面的乘法直接用传入的 `units`，
 * 而当前调用方传的是字符数——两处口径不一致，核对前不要照注释换算。
 */
const UNIT_PRICING: Record<string, Record<string, number>> = {
  // 每张图
  image: { "comfyui-image": 0, default: 0.04 },
  // 每秒生成的视频
  video: { "comfyui-video": 0, "seedance-2-0": 0.12, "wan-2-6-i2v": 0.1, default: 0.1 },
  // 每 1K 字符（口径待核对，见上方说明）
  tts: { default: 0.015 },
};

/**
 * 估算按单位计费的服务费用，金额单位 USD。
 *
 * `model` 转小写去空白后查表，查不到就走该 kind 的 `default`；`kind` 无表或 rate 缺失时
 * 返回 `costUsd: null`。返回的是 `rate * units` 原值，不取整。
 */
export function estimateUnitCost(
  kind: "image" | "video" | "tts",
  model: string,
  units: number,
): CostEstimate {
  const table = UNIT_PRICING[kind];
  const rate = table?.[model.toLowerCase().trim()] ?? table?.default;
  if (rate === undefined) return { costUsd: null, costSource: "unknown" };
  return { costUsd: rate * units, costSource: "price" };
}
