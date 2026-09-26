/**
 * 结构化提示词槽位与自由文本之间的序列化转换。
 *
 * 纯函数，无副作用。这里只承载数据模型支持的六个槽位；负向提示词由 `negativePromptSegment.ts` 单独处理。
 * `applySlots` 后自由文本重新成为唯一事实来源，槽位视图只是编辑辅助，不作为第二份持久状态。
 */

/** 按序列化协议排列的六个可选槽位；顺序变化会改变文本解析结果。 */
export const PROMPT_SLOT_KEYS = ["subject", "action", "scene", "camera", "style", "audio"] as const;

/** 自由文本可映射到的提示词槽位键。 */
export type PromptSlotKey = (typeof PROMPT_SLOT_KEYS)[number];

/** 各个语义段落的可选文本；缺省槽位在往返序列化时保持位置。 */
export interface PromptSlots {
  subject?: string;
  action?: string;
  scene?: string;
  camera?: string;
  style?: string;
  audio?: string;
}

/** 参考素材影响生成结果的强度等级。 */
export type ReferenceStrength = "low" | "medium" | "high";

/** 未显式选择时采用的参考强度。 */
export const REFERENCE_STRENGTH_DEFAULT: ReferenceStrength = "medium";

/** 下拉选项用的中文标签；强度本身以 `low`/`medium`/`high` 存储，改标签不改存储值。 */
const REFERENCE_STRENGTH_PHRASES: Record<ReferenceStrength, string> = {
  low: "弱参考",
  medium: "中等参考强度",
  high: "高度贴合参考",
};

/** 文本解析结果；无法无损分配到固定槽位时 slots 为 null。 */
export interface TextToSlotsResult {
  /** 成功时的槽位映射，空输入返回空对象；失败时为 null。 */
  slots: PromptSlots | null;
  /** false 表示分段数超出可表示槽位，调用方应保留原文。 */
  ok: boolean;
}

/** 按固定槽位顺序拼接文本；保留中间空段以支持无损往返。 */
export function slotsToText(slots: PromptSlots): string {
  const parts: string[] = [];
  for (const key of PROMPT_SLOT_KEYS) {
    const value = slots[key];
    parts.push(value ? value.trim() : "");
  }
  // 尾部空槽位不输出；中间空槽位以空段占位（产生连续分隔符），保证
  // textToSlots(slotsToText(s)).slots === s 的往返不变量；
  // 见 `docs/designs/2026-08-12-提示词可控编辑与增强.md` D-011～D-012。
  while (parts.length && !parts[parts.length - 1]) parts.pop();
  // 分隔符固定为全角逗号，必须落在 textToSlots 的切分字符集内，否则往返不成立。
  return parts.join("，");
}

/** 将参考强度映射为提示词中使用的中文短语。 */
export function referenceStrengthPhrase(strength: ReferenceStrength): string {
  return REFERENCE_STRENGTH_PHRASES[strength];
}

/** 将文本按常见分隔符拆成固定槽位；超出槽位数时拒绝部分解析。 */
export function textToSlots(text: string): TextToSlotsResult {
  // 空白输入是有效的空槽位草稿；解析失败只用于分段数量超出模型范围。
  if (!text || !text.trim()) return { slots: {}, ok: true };
  // 按单个分隔符切分并保留空段：空段是 slotsToText 对中间空槽位的占位，
  // 首尾空段是自然语言标点而非槽位，忽略之。
  const raw = text.split(/[，,。.\n;；]/);
  while (raw.length && !raw[0]?.trim()) raw.shift();
  while (raw.length && !raw[raw.length - 1]?.trim()) raw.pop();
  if (raw.length === 0) return { slots: {}, ok: true };
  if (raw.length > PROMPT_SLOT_KEYS.length) return { slots: null, ok: false };

  const slots: PromptSlots = {};
  for (let i = 0; i < raw.length; i++) {
    const key = PROMPT_SLOT_KEYS[i];
    if (!key) return { slots: null, ok: false };
    const value = raw[i]?.trim();
    if (value) slots[key] = value;
  }
  return { slots, ok: true };
}
