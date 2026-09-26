"use client";

/**
 * 反馈栈的渲染 owner：把 store 里 `visible` 的那几条渲染成右下角的 toast 列，并按各自的
 * `dismissAt` 定时关闭。
 *
 * 数据通道：`useFeedbackStore.visible`（排队、合并与上限都在 store）→ 本组件 → `FeedbackToast`。
 * 边界：不做去重与上限判断；`error` 档没有自动消失（`dismissAt === null`），只能由用户点关闭按钮，
 * 因为报错信息应该在用户处理前一直可见。
 * 不变量：
 *   1. `dismissAt` 是绝对时间戳（ms），不是剩余时长；定时器延迟在每次渲染时用
 *      `dismissAt - Date.now()` 现算，所以列表变化后重建定时器不会把已等待的时间清零；
 *   2. 只要 `visible` 换了引用就整体重建定时器（effect 依赖 `visible`），旧定时器在清理函数里全部
 *      `clearTimeout`，同一 entry 不会挂两个定时器；
 *   3. z 轴只用命名阶梯 `z-menu`：位于 helper launcher 之上、modal 层之下；不得改成数字 z-index。
 * 被 `FeedbackStack.test.tsx` 按源码文本扫描：必须保留 `pointer-events-none`、`bottom-16 right-4`、
 * `z-menu` 与 `entry.dismissAt`，且不得出现数字 z-index 写法。
 * 空列表返回 `null`，不渲染空容器。
 * 响应式：宽度取 `min(480px, 100vw - 2rem)`，窄屏不溢出。动画：无。
 */

import { useFeedbackStore } from "@/lib/feedback/feedbackStore";
import { useI18n } from "@/lib/i18n/provider";
import React from "react";
import { useEffect } from "react";
import { FeedbackToast } from "./FeedbackToast";

/** 挂载位置与层级由这里的类名固定；定时关闭逻辑见上方文件头的不变量。 */
export function FeedbackStack() {
  const { t } = useI18n();
  const visible = useFeedbackStore((state) => state.visible);
  const dismiss = useFeedbackStore((state) => state.dismiss);

  useEffect(() => {
    // 延迟按剩余时间现算（`dismissAt` 是绝对时间戳）；`Math.max(0, …)` 让已经过期的条目立刻关闭，
    // 而不是丢给 setTimeout 一个负数。
    const timers = visible.flatMap((entry) => {
      if (entry.dismissAt === null) return [];
      return [
        window.setTimeout(() => dismiss(entry.id), Math.max(0, entry.dismissAt - Date.now())),
      ];
    });
    return () => {
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, [dismiss, visible]);

  if (visible.length === 0) return null;
  return (
    <div
      data-feedback-stack
      className="pointer-events-none fixed bottom-16 right-4 z-menu max-w-[min(480px,calc(100vw-2rem))] flex flex-col gap-2"
      aria-label={t.feedbackLabel}
    >
      {visible.map((entry) => (
        <FeedbackToast key={entry.id} entry={entry} onDismiss={() => dismiss(entry.id)} />
      ))}
    </div>
  );
}
