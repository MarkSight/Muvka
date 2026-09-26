/**
 * Agent 文本提案的前后对比卡：左边划掉原内容，右边显示改写后的内容，底下是接受/拒绝。
 *
 * UI owner：由 Agent 对话的步骤块在工具调用旁渲染（`write_project_state` 且 kind 属于文本类时）。
 * 数据来源：两段文本都由工具调用输出解析而来，本组件不发请求；点「接受」只是把提案交回宿主，
 * 落库由宿主决定。
 * 渲染状态：只有显示与「已忽略」两态（忽略即本地卸载，不接受二次确认），没有 loading/error。
 * 边界：配色走注册过的 `--mal-diff-*` 单例，被 `AgentSurface.tokens.test.tsx` 按源码文本扫描——
 * 这里不得出现 Tailwind 调色板类、hex/rgb 字面量与方括号字号写法。
 */
"use client";

import { useI18n } from "@/lib/i18n/provider";
import React, { useState } from "react";

/**
 * 渲染一张提案对比卡。
 *
 * `onAccept` 由宿主执行实际写入；`onReject` 会在组件自行隐藏之前先被调用，宿主可据此记账。
 * 拒绝后卡片不会恢复显示（状态是本地的，重新挂载才会回来）。
 */
export function AgentProposalDiffCard({
  before,
  after,
  onAccept,
  onReject,
}: {
  before: string;
  after: string;
  onAccept: () => void;
  onReject: () => void;
}) {
  const { t } = useI18n();
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;
  return (
    <section
      className="space-y-2 rounded-xl border border-edge bg-panel p-3"
      aria-label={t.agentProposalAccept}
    >
      {/* §2.4 diff 单例：`--mal-diff-*` 在 tailwind.config.ts 里没有语义名，而 §2.7 禁止
          写 hex/rgb 字面量，所以两侧直接用 inline style 消费注册过的 token。 */}
      <div
        className="whitespace-pre-wrap rounded-lg p-2 text-12 line-through"
        style={{ backgroundColor: "var(--mal-diff-del-bg)", color: "var(--mal-diff-del-fg)" }}
      >
        {before}
      </div>
      <div
        className="whitespace-pre-wrap rounded-lg p-2 text-14"
        style={{ backgroundColor: "var(--mal-diff-add-bg)", color: "var(--mal-diff-add-fg)" }}
      >
        {after}
      </div>
      <div className="flex gap-1">
        <button type="button" className="btn btn-sm" onClick={onAccept}>
          {t.agentProposalAccept}
        </button>
        <button
          type="button"
          className="btn-ghost btn-sm"
          onClick={() => {
            onReject();
            setDismissed(true);
          }}
        >
          {t.agentProposalReject}
        </button>
      </div>
    </section>
  );
}
