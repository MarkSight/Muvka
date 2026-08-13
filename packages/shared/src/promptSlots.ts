/**
 * Structured prompt slots <-> free-text serialization.
 *
 * Pure functions, no side effects. The six optional slots are the subset of
 * the seven-element prompt vocabulary that maps onto our data model; the
 * "negative" element is handled by `negativePromptSegment.ts` and does NOT
 * appear here. After `applySlots` the free text becomes the single source of
 * truth again - the slot view is an optional editing aid, never a second
 * persisted state.
 */

export const PROMPT_SLOT_KEYS = ["subject", "action", "scene", "camera", "style", "audio"] as const;

export type PromptSlotKey = (typeof PROMPT_SLOT_KEYS)[number];

export interface PromptSlots {
  subject?: string;
  action?: string;
  scene?: string;
  camera?: string;
  style?: string;
  audio?: string;
}

export type ReferenceStrength = "low" | "medium" | "high";

export const REFERENCE_STRENGTH_DEFAULT: ReferenceStrength = "medium";

const REFERENCE_STRENGTH_PHRASES: Record<ReferenceStrength, string> = {
  low: "弱参考",
  medium: "中等参考强度",
  high: "高度贴合参考",
};

export interface TextToSlotsResult {
  slots: PromptSlots | null;
  ok: boolean;
}

export function slotsToText(slots: PromptSlots): string {
  const parts: string[] = [];
  for (const key of PROMPT_SLOT_KEYS) {
    const value = slots[key];
    parts.push(value ? value.trim() : "");
  }
  // 尾部空槽位不输出；中间空槽位以空段占位（产生连续分隔符），保证
  // textToSlots(slotsToText(s)).slots === s 的往返不变量（D-012）。
  while (parts.length && !parts[parts.length - 1]) parts.pop();
  return parts.join("，");
}

export function referenceStrengthPhrase(strength: ReferenceStrength): string {
  return REFERENCE_STRENGTH_PHRASES[strength];
}

export function textToSlots(text: string): TextToSlotsResult {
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
