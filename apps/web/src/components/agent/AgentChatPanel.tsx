/**
 * 阶段页右侧的停靠式 Agent 聊天面板（小说/剧本/生产页都用它）。
 *
 * 数据通道：页面上下文来自 `AgentSurfaceProvider`（`useAgentSurfaceContext`），随每轮请求的
 * `context` 一起发给服务端；对话本身由共享的 `AgentConversation` 渲染，全页 Agent 控制台用的是
 * 同一个组件——本文件不持有会话状态，也不重复实现聊天逻辑。
 * 渲染状态：收起时只剩右上角的悬浮按钮；展开时是侧栏加对话。会话内部的 loading / 空态 / 错误
 * 都归 `AgentConversation`。
 * 响应式：`<xl` 固定定位覆盖在内容右侧（宽度取 380px 与视口宽度的较小值），`xl` 及以上回到
 * 文档流，成为真正的右栏。
 * 开关持久化：读 `agentPanelOpen` 失败（隐私模式等）按收起处理；写失败只是这次会话内的开关失效，
 * 不报错也不回滚 UI。
 * 被 `agentContextContract.test.ts` 按源码文本扫描：本面板必须继续从 surface context 取值，
 * 并把同一个上下文对象原样传给对话框。
 */
"use client";

import { useI18n } from "@/lib/i18n/provider";
import { DoorClosed, DoorOpen } from "lucide-react";
import { useEffect, useState } from "react";
import { AgentConversation } from "./AgentConversation";
import { useAgentSurfaceContext } from "./AgentSurfaceContext";

/**
 * 可折叠的右侧聊天面板。
 *
 * 展开状态先按收起渲染，挂载后再从 localStorage 读——避免服务端渲染与首帧不一致。
 * 传给 `AgentConversation` 的 `context` 只描述当前页面（阶段、页签、集），不含会话内容。
 */
export function AgentChatPanel({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const context = useAgentSurfaceContext();

  useEffect(() => {
    try {
      setOpen(localStorage.getItem("agentPanelOpen") === "1");
    } catch {
      setOpen(false);
    }
  }, []);

  useEffect(() => {
    /* 收起态时在文档根挂载标记，使页面工具行留出避让悬浮按钮的右内边距 */
    if (!open) {
      document.documentElement.dataset.agentPanelCollapsed = "true";
    } else {
      delete document.documentElement.dataset.agentPanelCollapsed;
    }
    return () => {
      delete document.documentElement.dataset.agentPanelCollapsed;
    };
  }, [open]);
  const toggle = (next: boolean) => {
    setOpen(next);
    try {
      localStorage.setItem("agentPanelOpen", next ? "1" : "0");
    } catch {
      /* 存储不可用时只保留本次会话内的开关状态 */
    }
  };

  if (!open) {
    return (
      <button
        type="button"
        title={t.openAgentPanel}
        aria-label={t.openAgentPanel}
        className="fixed right-3 top-3 z-overlay rounded-full border border-line bg-panel p-2 text-fg-muted transition-colors hover:text-fg-heading"
        onClick={() => toggle(true)}
      >
        <DoorClosed size={16} />
      </button>
    );
  }

  return (
    <aside className="fixed inset-y-0 right-0 z-drawer flex h-dvh w-[min(380px,100vw)] shrink-0 xl:static flex-col border-l border-line bg-panel">
      <header className="flex items-center justify-between border-b border-line px-3 py-2">
        <span className="text-14 font-medium text-fg-heading">{t.agentPanel}</span>
        <button
          type="button"
          title={t.closeAgentPanel}
          aria-label={t.closeAgentPanel}
          className="text-fg-muted transition-colors hover:text-fg-heading"
          onClick={() => toggle(false)}
        >
          <DoorOpen size={16} />
        </button>
      </header>
      <AgentConversation projectId={projectId} context={context} />
    </aside>
  );
}
