"use client";

/**
 * 反馈栈与 a11y 播报区的挂载点：在应用根部渲染两者，并向各自的 store 宣告「已挂载」。
 *
 * 数据通道：页面与查询层 → `useFeedbackStore.notify` / `useStatusAnnouncerStore.announce` →
 * 本组件挂载的 `<FeedbackStack>`、`<StatusAnnouncer>`。
 * 边界：只管挂载与组合。队列、合并键、条数上限与自动消失时长在 `lib/feedback/feedbackStore.ts`；
 * 单条样式在 `FeedbackToast`；在 provider 树中的位置由 `AppProviders` 决定。
 * 不变量：`useFeedback` 与 `useStatusAnnouncer` 在 `mounted` 为 false 时分别抛
 * `feedback:not_mounted`、`announcer:not_mounted`，所以本组件必须包住所有会发反馈的页面；
 * 卸载时把两个 store 都置回未挂载——此后调用 `notify`/`announce` 会直接抛错，而不是把内容塞进一个
 * 没人渲染的队列。
 * 被 `feedbackUndoComposition.test.tsx` 按源码文本扫描：`setFeedbackMounted(true)` 与
 * `setAnnouncerMounted(true)` 这两处调用字面必须保留。
 * 响应式：无。动画：无。
 */

import { useFeedbackStore } from "@/lib/feedback/feedbackStore";
import { useStatusAnnouncerStore } from "@/lib/feedback/statusAnnouncerStore";
import React from "react";
import { useEffect } from "react";
import { FeedbackStack } from "./FeedbackStack";
import { StatusAnnouncer } from "./StatusAnnouncer";

/**
 * 挂载反馈栈与播报区，并把「已挂载」写进两个 store。
 *
 * 副作用：挂载时 `setMounted(true)`、卸载时 `setMounted(false)`；两个 setter 是 zustand 的稳定引用，
 * effect 只在挂载与卸载各执行一次。`children` 原样透传，本组件不改动也不包裹它们。
 */
export function FeedbackProvider({ children }: { children: React.ReactNode }) {
  const setFeedbackMounted = useFeedbackStore((state) => state.setMounted);
  const setAnnouncerMounted = useStatusAnnouncerStore((state) => state.setMounted);

  useEffect(() => {
    setFeedbackMounted(true);
    setAnnouncerMounted(true);
    return () => {
      setFeedbackMounted(false);
      setAnnouncerMounted(false);
    };
  }, [setAnnouncerMounted, setFeedbackMounted]);

  return (
    <React.Fragment>
      <FeedbackStack />
      <StatusAnnouncer />
      {children}
    </React.Fragment>
  );
}
