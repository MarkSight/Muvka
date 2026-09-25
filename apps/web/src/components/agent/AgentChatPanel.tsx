"use client";

import { useI18n } from "@/lib/i18n/provider";
import { DoorClosed, DoorOpen } from "lucide-react";
import { useEffect, useState } from "react";
import { AgentConversation } from "./AgentConversation";
import { useAgentSurfaceContext } from "./AgentSurfaceContext";

// Usage formatters live with the conversation now; re-exported here so existing
// importers (e.g. settings/UsageSection) keep their import path.
export { formatTokens, formatCost } from "./AgentConversation";

/**
 * Collapsible right-side agent chat panel (Novel / Script / Production). It is
 * the stage-docked surface; the conversation itself is the shared
 * AgentConversation, which the full-page agent console also renders.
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
  const toggle = (next: boolean) => {
    setOpen(next);
    try {
      localStorage.setItem("agentPanelOpen", next ? "1" : "0");
    } catch {
      /* Session-only preference when storage is unavailable. */
    }
  };

  if (!open) {
    return (
      <button
        type="button"
        title={t.openAgentPanel}
        aria-label={t.openAgentPanel}
        className="fixed right-3 top-3 z-overlay rounded-full border border-edge bg-panel p-2 text-zinc-400 transition-colors hover:text-white"
        onClick={() => toggle(true)}
      >
        <DoorClosed size={16} />
      </button>
    );
  }

  return (
    <aside className="fixed inset-y-0 right-0 z-drawer flex h-dvh w-[min(380px,100vw)] shrink-0 xl:static flex-col border-l border-edge bg-panel">
      <header className="flex items-center justify-between border-b border-edge px-3 py-2">
        <span className="text-14 font-medium text-white">{t.agentPanel}</span>
        <button
          type="button"
          title={t.closeAgentPanel}
          aria-label={t.closeAgentPanel}
          className="text-zinc-400 transition-colors hover:text-white"
          onClick={() => toggle(false)}
        >
          <DoorOpen size={16} />
        </button>
      </header>
      <AgentConversation projectId={projectId} context={context} />
    </aside>
  );
}
