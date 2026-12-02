/** 项目阶段导航提供对话开关。宽屏并排参照正文，手机在面板中对话。 */
"use client";

import { useI18n } from "@/lib/i18n/provider";
import { MessagesSquare, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AgentConversation } from "./AgentConversation";
import { useAgentSurfaceContext } from "./AgentSurfaceContext";

/**
 * 可折叠的右侧聊天面板。
 *
 * 展开状态先按收起渲染，挂载后再从 localStorage 读——避免服务端渲染与首帧不一致。
 * 传给 `AgentConversation` 的 `context` 只描述当前页面（阶段、页签、集），不含会话内容。
 */
export function AgentChatPanel({
  projectId,
  panelHost,
}: { projectId: string; panelHost: HTMLElement | null }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const context = useAgentSurfaceContext();
  const panelId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const dismissButton = useRef<HTMLButtonElement>(null);
  const focusPanel = useRef(false);
  useEffect(() => {
    if (open && panelHost && focusPanel.current) {
      dismissButton.current?.focus();
      focusPanel.current = false;
    }
  }, [open, panelHost]);

  useEffect(() => {
    try {
      setOpen(localStorage.getItem("agentPanelOpen") === "1");
    } catch {
      setOpen(false);
    }
  }, []);

  const toggle = (next: boolean) => {
    setOpen(next);
    try {
      localStorage.setItem("agentPanelOpen", next ? "1" : "0");
    } catch {
      /* 存储不可用时只保留本次会话内的开关状态 */
    }
  };

  const close = () => {
    toggle(false);
    trigger.current?.focus();
  };
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="project-utility project-assistant-toggle"
        title={open ? t.closeAgentPanel : t.openAgentPanel}
        aria-label={open ? t.closeAgentPanel : t.openAgentPanel}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => {
          focusPanel.current = !open;
          toggle(!open);
        }}
      >
        <MessagesSquare size={16} aria-hidden="true" />
        <span>{t.agentPanel}</span>
      </button>
      {open &&
        panelHost &&
        createPortal(
          <aside
            id={panelId}
            className="project-assistant-panel"
            aria-label={t.agentPanel}
            onKeyDown={(event) => {
              if (event.key === "Escape" && !event.defaultPrevented) close();
            }}
          >
            <header>
              <span>{t.agentPanel}</span>
              <button
                type="button"
                className="project-utility"
                ref={dismissButton}
                aria-label={t.close}
                title={t.closeAgentPanel}
                onClick={close}
              >
                <X size={16} aria-hidden="true" />
              </button>
            </header>
            <AgentConversation projectId={projectId} context={context} />
          </aside>,
          panelHost,
        )}
    </>
  );
}
