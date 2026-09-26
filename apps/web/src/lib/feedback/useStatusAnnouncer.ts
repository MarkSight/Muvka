"use client";

/**
 * 播报区的组件侧入口：转给 store，并在播之前确认组件树里挂载了播报区。
 *
 * 不变量：`mounted` 为 false 时 `announce` 抛 `Error("announcer:not_mounted")`——播报没人渲染就是
 * 静默丢失，宁可让调用点当场失败。
 * 被 `apps/web/src/components/feedback/feedbackUndoComposition.test.tsx` 按源码文本扫描：
 * `Error("announcer:not_mounted")` 这个调用字面必须保留。
 */

import { useStatusAnnouncerStore } from "./statusAnnouncerStore";
import type { AnnouncerPoliteness } from "./types";

/**
 * 拿播报函数；文案由调用方本地化后传入，缺省 `polite` 档。
 *
 * 挂载由 `FeedbackProvider` 在根部声明；未挂载时抛错，不做静默降级。
 */
export function useStatusAnnouncer() {
  const mounted = useStatusAnnouncerStore((state) => state.mounted);
  const announce = useStatusAnnouncerStore((state) => state.announce);
  return {
    announce: (text: string, politeness?: AnnouncerPoliteness) => {
      if (!mounted) throw new Error("announcer:not_mounted");
      announce(text, politeness);
    },
  };
}
