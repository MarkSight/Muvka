/**
 * 回页面时的任务回顾：算「上次离开之后结束的任务」，并把「已看过」时间戳落到 localStorage。
 *
 * 数据通道：`useTaskQueue` 的任务行 + localStorage 里的 lastSeenAt → `ResumeRecapBanner`。
 * 不变量：时间戳一律 epoch 毫秒，键按项目隔离（`<前缀><projectId>`），切项目不会串数据；
 * 存储读写在隐私模式、配额满或 SSR 下都可能失败，失败按「没有记录 / 不记录」处理，不能挡住队列界面。
 * 边界：只算列表，不发请求、不写服务端。
 */

import type { TaskRow } from "./taskQueueStore";

/** 横幅一次最多列出的条数；多出来的只报条数，避免一次回顾把页面撑长。 */
export const RESUME_RECAP_CAP = 20;
const LAST_SEEN_AT_PREFIX = "markartland.queueLastSeenAt.";

/** 某项目「上次看过」时间戳的存储键；按项目隔离是这里的唯一理由。 */
export function lastSeenAtKey(projectId: string): string {
  return `${LAST_SEEN_AT_PREFIX}${projectId}`;
}

/**
 * 读该项目的「上次看过」时间戳，单位 epoch 毫秒。
 *
 * 返回 null 的含义是「没有可用的记录」：从没写过、值被清空、不是有限数、存储读不到或不在浏览器环境。
 * 调用方据此区分「首次进入」与「确实没有新任务」。
 */
export function readLastSeenAt(projectId: string): number | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(lastSeenAtKey(projectId));
    if (raw === null || raw.trim() === "") return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * 记录该项目的「上次看过」时间戳，单位 epoch 毫秒。
 *
 * 存储写失败时静默返回：隐私模式或配额满都不该让队列界面出错。
 */
export function writeLastSeenAt(projectId: string, ts: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(lastSeenAtKey(projectId), String(ts));
  } catch {
    // 存储被拒或写满都要放行，不能挡住队列界面。
  }
}

/**
 * 算回顾条目：`lastSeenAt` 之后结束（`endTime > lastSeenAt`）的成功 / 失败 / 已取消任务，
 * 按结束时间倒序，最多 {@link RESUME_RECAP_CAP} 条，多出来的记进 `overflow`。
 *
 * `lastSeenAt` 为 null（没有记录，通常是首次进入）返回空结果——历史任务不能当成刚结束的。
 * 只认有 `endTime` 的终态任务，运行中的不在此列。
 */
export function computeRecap(
  tasks: readonly TaskRow[],
  lastSeenAt: number | null,
): { items: TaskRow[]; overflow: number } {
  if (lastSeenAt === null) return { items: [], overflow: 0 };

  const completed = tasks
    .filter(
      (task) =>
        task.endTime !== null &&
        task.endTime > lastSeenAt &&
        (task.state === "succeeded" || task.state === "failed" || task.state === "cancelled"),
    )
    .sort((a, b) => (b.endTime ?? 0) - (a.endTime ?? 0));

  return {
    items: completed.slice(0, RESUME_RECAP_CAP),
    overflow: Math.max(0, completed.length - RESUME_RECAP_CAP),
  };
}
