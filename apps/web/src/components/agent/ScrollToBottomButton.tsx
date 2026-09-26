"use client";

import { useI18n } from "@/lib/i18n/provider";
import React from "react";

/**
 * 「回到底部」浮标；只在用户自己往上滚、脱离底部阈值后由宿主显示，点击行为由宿主的 `onClick` 决定。
 */
export function ScrollToBottomButton({ onClick }: { onClick: () => void }) {
  const { t } = useI18n();
  const label = t.scrollToBottom;
  return (
    <button
      type="button"
      // §5.2 图标按钮：本地化无障碍名与可见 tooltip 两者都要有（`AgentSurface.tokens.test.tsx` 断言）。
      title={label}
      aria-label={label}
      className="btn-ghost btn-xs shadow-menu"
      onClick={onClick}
      data-scroll-to-bottom
    >
      {label}
    </button>
  );
}
