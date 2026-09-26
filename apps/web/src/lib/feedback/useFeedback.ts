"use client";

/**
 * 反馈栈的组件侧入口：暴露 `notify` / `dismiss`，并在发之前确认组件树里真的挂载了反馈栈。
 *
 * 不变量：`mounted` 为 false 时 `notify` 抛 `Error("feedback:not_mounted")`——这是刻意的，
 * 往一个没人渲染的队列里塞内容等于静默丢失，宁可让调用点当场失败。
 * 被 `apps/web/src/components/feedback/feedbackUndoComposition.test.tsx` 按源码文本扫描：
 * `Error("feedback:not_mounted")` 这个调用字面必须保留。
 */

import { useFeedbackStore } from "./feedbackStore";
import type { FeedbackHandle, FeedbackInput } from "./types";

/**
 * 拿反馈栈的 `notify` 与 `dismiss`。
 *
 * 未挂载时只有 `notify` 抛错，`dismiss` 照常可用（关掉一条不存在的反馈是安全的 no-op）；
 * 挂载由 `FeedbackProvider` 在根部声明，退出登录或整页卸载时会退回未挂载。
 */
export function useFeedback(): {
  notify: (input: FeedbackInput) => FeedbackHandle;
  dismiss: (id: string) => void;
} {
  const mounted = useFeedbackStore((state) => state.mounted);
  const notify = useFeedbackStore((state) => state.notify);
  const dismiss = useFeedbackStore((state) => state.dismiss);
  return {
    notify: (input) => {
      if (!mounted) throw new Error("feedback:not_mounted");
      return notify(input);
    },
    dismiss,
  };
}
