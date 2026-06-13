/**
 * Model pricing tables + cost estimation, in USD.
 *
 * Billing semantics: promptTokens already INCLUDES
 * cache-read tokens (so they are subtracted before applying the input rate),
 * while cache-write tokens are additional and billed at the write rate.
 * Unknown models return null cost — never guessed.
 */

export interface TextUsage {
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface CostEstimate {
  costUsd: number | null;
  costSource: "price" | "unknown";
}

interface TextRates {
  /** USD per million input tokens (cache miss) */
  input: number;
  /** USD per million output tokens */
  output: number;
  /** USD per million cache-read tokens */
  cacheRead: number;
  /** USD per million cache-write tokens */
  cacheWrite: number;
}

const TEXT_PRICING: Record<string, TextRates> = {
  // DeepSeek V3.2 unified pricing (chat + reasoner)
  "deepseek-chat": { input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0.28 },
  "deepseek-reasoner": { input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0.28 },
  // Anthropic
  "claude-sonnet-4-6": { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-haiku-4-5-20251001": { input: 1.0, output: 5.0, cacheRead: 0.1, cacheWrite: 1.25 },
  // Moonshot Kimi
  "kimi-k2-0905-preview": { input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0.6 },
  // Local models are free
  "local-model": { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

/** Normalize a model name to a pricing-table key (version-suffix tolerant). */
function normalizeTextModel(model: string): string | null {
  const m = model.toLowerCase().trim();
  if (!m) return null;
  if (m in TEXT_PRICING) return m;
  for (const key of Object.keys(TEXT_PRICING)) {
    // Either direction of version-suffix tolerance; the shorter side must
    // still be a substantial prefix so "" or "c" never match.
    if (m.startsWith(key) || (m.length >= 8 && key.startsWith(m))) return key;
  }
  if (m.includes("deepseek")) return m.includes("reason") ? "deepseek-reasoner" : "deepseek-chat";
  return null;
}

export function estimateTextCost(model: string, usage: TextUsage): CostEstimate {
  const key = normalizeTextModel(model);
  const rates = key ? TEXT_PRICING[key] : undefined;
  if (!rates) return { costUsd: null, costSource: "unknown" };

  const cacheRead = usage.cacheReadTokens ?? 0;
  const cacheWrite = usage.cacheWriteTokens ?? 0;
  // promptTokens includes cache-read tokens; cache-write tokens are extra.
  const regularInput = Math.max(0, usage.promptTokens - cacheRead);

  const costUsd =
    (regularInput / 1_000_000) * rates.input +
    (usage.completionTokens / 1_000_000) * rates.output +
    (cacheRead / 1_000_000) * rates.cacheRead +
    (cacheWrite / 1_000_000) * rates.cacheWrite;
  return { costUsd, costSource: "price" };
}

/** Unit pricing for non-token services: USD per unit. */
const UNIT_PRICING: Record<string, Record<string, number>> = {
  // per generated image
  image: { "comfyui-image": 0, default: 0.04 },
  // per generated video second
  video: { "comfyui-video": 0, "seedance-2-0": 0.12, "wan-2-6-i2v": 0.1, default: 0.1 },
  // per 1K characters synthesized
  tts: { default: 0.015 },
};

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
