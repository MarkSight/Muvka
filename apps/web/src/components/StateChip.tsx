"use client";

/**
 * 生成对象状态的统一 chip：把各种状态字符串归并到六个视觉组后上色。
 *
 * UI owner：任务、候选、资产、轨道、分镜等处的状态展示；各处的状态取值归各自的读模型所有，
 * 这里只负责映射与呈现。
 * 数据通道：`state` 字符串 prop + 可选的 `error`（失败原因）由调用方传入，本组件不取数、不缓存。
 * 状态集合：见 `STATE_GROUPS`，覆盖共享 `TaskState`、连续性与候选状态、批量对账扩展状态。
 * 响应式：内联 chip，跟随所在容器，无断点分支。
 * 动画：仅在选择显示 spinner 时用一个 `animate-spin` 圆环；`globals.css` 的
 * `prefers-reduced-motion` 块未覆盖它，减少动态偏好下仍会转；纯装饰，不影响功能。
 * 视觉契约见 `docs/design-rules/DESIGN.md` §2.4（D-006 状态五态统一）。
 */

import { useI18n } from "@/lib/i18n/provider";
import React from "react";

// 生成对象的状态只按五个语义态呈现——`queued`（中性）/ `running`（橙）/ `awaiting`（青）/
// `succeeded`（绿）/ `failed`（红）——外加 `cancelled`/`stale` 的中性三级处理。本组件可能收到的
// 每个状态字符串（共享 `TaskState` 集合、连续性与候选状态、下面的批量对账扩展）都落到这六个
// 视觉组之一，没有哪个状态自带颜色。
/** 状态归并后的六个视觉组，决定 chip 的底色/文字色与状态点颜色。 */
type StateGroup = "neutral" | "running" | "awaiting" | "success" | "warning" | "danger";

/** 每组 chip 的底色与文字色（`-soft` 底 + `-fg` 字），取值见视觉规范 §2.4。 */
const GROUP_CLASSES: Record<StateGroup, string> = {
  neutral: "bg-chip text-fg-subtle",
  running: "bg-status-running-soft text-status-running-fg",
  awaiting: "bg-status-awaiting-soft text-status-awaiting-fg",
  success: "bg-status-success-soft text-status-success-fg",
  warning: "bg-status-warning-soft text-status-warning-fg",
  danger: "bg-status-danger-soft text-status-danger-fg",
};

/** 每组状态点在无 spinner 时的实心圆底色（solid），与 `GROUP_CLASSES` 一一对应。 */
const GROUP_DOT_CLASSES: Record<StateGroup, string> = {
  neutral: "bg-fg-subtle",
  running: "bg-status-running",
  awaiting: "bg-status-awaiting",
  success: "bg-status-success",
  warning: "bg-status-warning",
  danger: "bg-status-danger",
};

/** 状态字符串到视觉组的映射；未登记的状态落回 `neutral`，不会因为新状态出现而报错。 */
export const STATE_GROUPS: Record<string, StateGroup> = {
  idle: "neutral",
  // 任务自己的 `pending` 表示已受理、在等调度位，不只是空闲，所以与 `queued` 同组；
  // 仍是中性，因为还没有可见的运行产物。
  pending: "neutral",
  queued: "neutral",
  generating: "running",
  running: "running",
  succeeded: "success",
  failed: "danger",
  // `cancelled` 用中性三级色，靠文案与图标区分，不占一个状态色。
  cancelled: "neutral",
  // 远端 worker 仍在生产（`videoRemoteRecovery.ts` 的 `RECOVERABLE_STATES` 与 `generating` 同组），
  // 读作运行中，不是等用户确认的 `awaiting`。
  remote_pending: "running",
  // 本地任务已被放弃后的后台记账：五态里没有合适的槽，跟 cancelled/expired 一样保持中性，
  // 不借用活动态颜色。
  abandoned_pending: "neutral",
  expired: "neutral",
  ignored: "neutral",
  // 远端查询中断窗口超时后暂停自动轮询，待用户重查或放弃，按中性状态呈现（D-1115 / D-1116）。
  interrupted: "neutral",
  // 共享 `TaskState` 之外的宣发批量与对账状态。
  completed: "success",
  completed_with_failures: "warning",
  stopping: "running",
  stopped: "neutral",
  blocked: "danger",
  waiting: "awaiting",
  approved: "success",
};

/** 还在等结果的三个状态：调用方开启 spinner 时用转圈代替静态状态点。 */
const SPINNING_STATES = new Set(["pending", "queued", "generating"]);

/**
 * 渲染状态 chip。
 *
 * 文案取 i18n 的 `state_<state>`，没有对应翻译时直接显示状态字符串本身（新状态不会变成空白）。
 * `error` 只在 `state` 为 `failed` 时挂到 `title` 上，其余状态即使传了也不显示。
 * `showSpinner` 由调用方决定是否用转圈（列表里静态点更安静），为真时也只有 `SPINNING_STATES` 会转。
 */
export function StateChip({
  state,
  error,
  showSpinner = false,
}: {
  state: string;
  error?: string | null;
  showSpinner?: boolean;
}) {
  const { t } = useI18n();
  const label = (t as Record<string, string>)[`state_${state}`] ?? state;
  const group = STATE_GROUPS[state] ?? "neutral";
  const spinning = showSpinner && SPINNING_STATES.has(state);
  return (
    <span
      data-status-group={group}
      className={`chip inline-flex items-center gap-1 ${GROUP_CLASSES[group]}`}
      title={state === "failed" && error ? error : undefined}
    >
      {spinning ? (
        <span className="h-2 w-2 animate-spin rounded-full border border-current border-t-transparent" />
      ) : (
        <span className={`h-2 w-2 shrink-0 rounded-full ${GROUP_DOT_CLASSES[group]}`} />
      )}
      {label}
    </span>
  );
}
