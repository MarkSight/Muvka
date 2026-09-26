"use client";

/**
 * 回到页面时的任务回顾横幅：列出上次离开之后结束的任务，点关闭即更新「已看过」时间。
 *
 * 数据通道：`useTaskQueue(projectId)` 给任务行；「上次看过」的时间戳存在 localStorage（键由
 * `queueResumeRecap` 决定），单位 epoch 毫秒。
 * 状态：首次进入（没有记录）只写入当前时间、不显示——不能把历史任务当成刚完成；有记录但没有新结束的
 * 任务时整块不渲染；新结束的任务超过 20 条时只列出 20 条，其余用条数提示。
 * 时间语义：只统计 `endTime > lastSeenAt` 的终态任务（成功 / 失败 / 已取消），按结束时间倒序。
 * 布局：单列、无断点分叉。
 */

import { StateChip } from "@/components/StateChip";
import { computeRecap, readLastSeenAt, writeLastSeenAt } from "@/lib/client/queueResumeRecap";
import { taskDescription } from "@/lib/client/taskDescription";
import { taskNavigationPath } from "@/lib/client/taskNavigation";
import { useTaskQueue } from "@/lib/client/taskQueueStore";
import { useI18n } from "@/lib/i18n/provider";
import Link from "next/link";
import React, { useEffect, useMemo, useState } from "react";

/** 任务关联对象；null 表示没有可跳转的目标。 */
type RelatedObject = { kind: string; id: string } | null;
/** 把 `{key}` 占位符换成数字；缺值时保留原占位符，方便发现漏传。 */
function interpolate(template: string, values: Record<string, number>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? `{${key}}`));
}

/** 只把已知的目标类型映射到既有项目页；未知类型退回任务页，链接总是可用。 */
export function resolveTaskHref(
  projectId: string,
  relatedObject: RelatedObject,
  payload?: Record<string, unknown>,
): string {
  return (
    taskNavigationPath(projectId, relatedObject, payload) ??
    `/p/${encodeURIComponent(projectId)}/tasks`
  );
}

/**
 * 渲染回顾横幅。
 *
 * 首次进入没有记录时只落一个时间戳并保持隐藏；`dismiss` 把「看过」推到当前时间，横幅随之消失。
 * 条目全部直接渲染，不折叠——`computeRecap` 已经按上限截断。
 */
export function ResumeRecapBanner({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const { tasks } = useTaskQueue(projectId);
  const [seen, setSeen] = useState<{ projectId: string; lastSeenAt: number | null } | null>(null);

  useEffect(() => {
    const stored = readLastSeenAt(projectId);
    // 没有记录：先记下当前时间再标记为「无回顾」，避免把历史任务当成刚结束
    if (stored === null) {
      const now = Date.now();
      writeLastSeenAt(projectId, now);
      setSeen({ projectId, lastSeenAt: null });
      return;
    }
    setSeen({ projectId, lastSeenAt: stored });
  }, [projectId]);

  // 切换项目时先回到未定态，不拿上一个项目的时间戳算回顾
  const lastSeenAt = seen?.projectId === projectId ? seen.lastSeenAt : undefined;
  // 未定态给空结果：等 effect 落定后再算，避免先闪一屏回顾
  const recap = useMemo(
    () => (lastSeenAt === undefined ? { items: [], overflow: 0 } : computeRecap(tasks, lastSeenAt)),
    [lastSeenAt, tasks],
  );

  if (lastSeenAt === undefined || recap.items.length === 0) return null;

  const dismiss = () => {
    // 关闭即把「看过」推到当前时间，下次进入不再提示这批任务
    const now = Date.now();
    writeLastSeenAt(projectId, now);
    setSeen({ projectId, lastSeenAt: now });
  };

  // 全部条目直接渲染，不折叠：computeRecap 已按 20 条上限截断，多余条数另有提示
  return (
    <aside
      aria-label={t.queueTitle}
      className="panel border-accent bg-accent-soft p-3 text-sm shadow-menu"
    >
      <div className="flex items-start justify-between gap-3">
        <p className="font-medium text-fg-heading">
          {interpolate(t.resumeRecapMessage, { count: recap.items.length + recap.overflow })}
        </p>
        <button
          type="button"
          className="-m-1 shrink-0 rounded-full p-1 text-lg leading-none text-fg-muted hover:bg-accent-soft hover:text-fg-heading"
          aria-label={t.resumeRecapDismiss}
          title={t.resumeRecapDismiss}
          onClick={dismiss}
        >
          ×
        </button>
      </div>

      <ul className="mt-2 space-y-1.5">
        {recap.items.map((task) => (
          <li key={task.id}>
            <Link
              href={resolveTaskHref(projectId, task.relatedObject, task.payload)}
              className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-fg hover:bg-accent-soft hover:text-fg-heading"
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate text-xs font-medium text-fg">
                  {taskDescription(t, task) ||
                    (t as Record<string, string>)[`taskType_${task.type}`] ||
                    task.type}
                </span>
                <span className="block truncate font-mono text-10 text-fg-subtle">
                  {(t as Record<string, string>)[`taskType_${task.type}`] ?? task.type}
                </span>
              </span>
              <StateChip state={task.state} error={task.failureReason} />
              <span className="shrink-0 text-xs text-accent-fg">{t.resumeRecapView}</span>
            </Link>
          </li>
        ))}
      </ul>

      {recap.overflow > 0 && (
        <p className="mt-2 text-xs text-fg-muted">
          {interpolate(t.resumeRecapOverflow, { count: recap.overflow })}
        </p>
      )}
    </aside>
  );
}
