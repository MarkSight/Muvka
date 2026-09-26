"use client";

/**
 * 屏幕阅读器播报区 owner：两个 `sr-only` 的 live region，把 store 里当前该播的文本读出来。
 *
 * 数据通道：`useStatusAnnouncerStore.announce(text, politeness)` 覆写对应档位的文本并自增 `nonce`
 * → 本组件渲染 polite / assertive 两条通道。
 * 不变量：
 *   1. 重复播报靠重建节点：`key` 里带 `nonce`，每次 announce 都换一个新 `<span>`；节点不变时相同文本
 *      不会被再次朗读，而调用方需要能连播同一句（例如连续两次操作都提示「已保存」）。
 *   2. `aria-atomic="true"`：文本整体播报，不拆片段。
 *   3. 空白文本在 store 里就被丢掉、`nonce` 也不动，所以清空不会引发一次空朗读。
 * 档位选择理由：`polite` 给「已保存」这类不打断当前朗读的进展；`assertive` 只给需要立刻知道的状态，
 * 两个 region 常驻挂载，不按需创建，避免屏幕阅读器来不及订阅新节点。
 * 状态集合：无 loading / empty / error 分支，只按文本渲染。响应式：无（`sr-only` 不占布局）。动画：无。
 */

import { useStatusAnnouncerStore } from "@/lib/feedback/statusAnnouncerStore";
import React from "react";

/** `role="status"` 带隐式 polite；assertive 档用显式 `aria-live` 覆盖它。 */
const STATUS_ROLE = "status";

/** 渲染两条播报通道；文本与 `nonce` 都取自 store，组件自身没有状态。 */
export function StatusAnnouncer() {
  const politeText = useStatusAnnouncerStore((state) => state.politeText);
  const assertiveText = useStatusAnnouncerStore((state) => state.assertiveText);
  const nonce = useStatusAnnouncerStore((state) => state.nonce);
  return (
    <>
      <span
        key={`polite-${nonce}`}
        className="sr-only"
        role={STATUS_ROLE}
        aria-live="polite"
        aria-atomic="true"
      >
        {politeText}
      </span>
      <span
        key={`assertive-${nonce}`}
        className="sr-only"
        role={STATUS_ROLE}
        aria-live="assertive"
        aria-atomic="true"
      >
        {assertiveText}
      </span>
    </>
  );
}
