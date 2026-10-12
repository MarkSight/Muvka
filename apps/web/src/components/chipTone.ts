/**
 * 状态 chip 的语义色组：与 `StateChip` 同一套登记 token（`-soft` 底 + `-fg` 字，DESIGN §2.4），
 * 给音色库 / 音效库这类自带状态词的 chip 复用，避免每个组件各写一遍颜色类。
 */
export type ChipTone = "neutral" | "running" | "success" | "warning" | "danger";

export const CHIP_TONE_CLASSES: Record<ChipTone, string> = {
  neutral: "bg-chip text-fg-subtle",
  running: "bg-status-running-soft text-status-running-fg",
  success: "bg-status-success-soft text-status-success-fg",
  warning: "bg-status-warning-soft text-status-warning-fg",
  danger: "bg-status-danger-soft text-status-danger-fg",
};
