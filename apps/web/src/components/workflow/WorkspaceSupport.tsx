"use client";

import { GlobalQueueWidget } from "@/components/queue/GlobalQueueWidget";
import { ResumeRecapBanner } from "@/components/queue/ResumeRecapBanner";
import { useTaskQueue } from "@/lib/client/taskQueueStore";
import { useI18n } from "@/lib/i18n/provider";
import { ListTodo, X } from "lucide-react";
import { type ReactNode, createContext, useContext, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ContinueBanner } from "./ContinueBanner";
import { WorkflowTodoPanel } from "./WorkflowTodoPanel";

type Panel = "resume" | "tasks" | "todo" | "continuity" | "context";
const SupportContext = createContext<{
  continuity: HTMLElement | null;
  context: HTMLElement | null;
}>({ continuity: null, context: null });

/** One global home for secondary information. Hidden panes remain mounted so a
 * close/open never acknowledges a recap or discards an in-progress settings draft. */
export function WorkspaceSupport({
  projectId,
  entryStageId,
  requestedTodo,
  onTodoHandled,
  children,
}: {
  projectId: string;
  entryStageId: string;
  requestedTodo: boolean;
  onTodoHandled: () => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const queue = useTaskQueue(projectId);
  const [open, setOpen] = useState(false);
  const [panel, setPanel] = useState<Panel>("tasks");
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const [contextHost, setContextHost] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (requestedTodo) {
      setOpen(true);
      setPanel("todo");
      onTodoHandled();
    }
  }, [requestedTodo, onTodoHandled]);
  useEffect(() => {
    if (!open) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !document.querySelector("dialog[open]")) setOpen(false);
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [open]);
  const panels: { id: Panel; label: string }[] = [
    { id: "tasks", label: t.queueTitle },
    { id: "resume", label: t.workspaceResume },
    { id: "todo", label: t.workflowTodoTitle },
    { id: "continuity", label: t.continuityTitle },
    { id: "context", label: t.workspacePageInfo },
  ];
  return (
    <SupportContext.Provider value={{ continuity: host, context: contextHost }}>
      {children}
      <div className="fixed bottom-3 right-3 z-40 max-w-[calc(100vw-1.5rem)]">
        <section
          hidden={!open}
          aria-label={t.workspaceSupport}
          className="panel mb-2 flex max-h-[calc(100dvh-6rem)] w-[min(36rem,calc(100vw-1.5rem))] flex-col overflow-hidden shadow-drawer"
        >
          <header className="flex shrink-0 items-center justify-between border-b border-line p-3">
            <h2 className="text-sm font-medium text-fg-heading">{t.workspaceSupport}</h2>
            <button
              type="button"
              className="btn-ghost"
              aria-label={t.close}
              onClick={() => setOpen(false)}
            >
              <X size={16} />
            </button>
          </header>
          <div
            className="flex shrink-0 flex-wrap gap-1 border-b border-line p-2"
            aria-label={t.workspaceSupport}
          >
            {panels.map((item) => (
              <button
                key={item.id}
                type="button"
                aria-pressed={panel === item.id}
                className={panel === item.id ? "btn btn-sm" : "btn-ghost btn-sm"}
                onClick={() => setPanel(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
          <div className="min-h-0 overflow-y-auto overscroll-contain p-3">
            <div hidden={panel !== "tasks"}>
              <GlobalQueueWidget projectId={projectId} embedded />
            </div>
            <div hidden={panel !== "resume"} className="space-y-3">
              <p className="text-xs text-fg-subtle">{t.workspaceResumeEmpty}</p>
              <ContinueBanner projectId={projectId} entryStageId={entryStageId} />
              <ResumeRecapBanner projectId={projectId} />
            </div>
            <div hidden={panel !== "todo"}>
              <WorkflowTodoPanel projectId={projectId} onClose={() => setOpen(false)} />
            </div>
            <div hidden={panel !== "context"}>
              <div ref={setContextHost} className="support-continuity-slot" />
              <p className="support-continuity-empty text-sm text-fg-subtle">{t.empty}</p>
            </div>
            <div hidden={panel !== "continuity"}>
              <div ref={setHost} className="support-continuity-slot" />
              <p className="support-continuity-empty text-sm text-fg-subtle">
                {t.workspaceContinuityEmpty}
              </p>
            </div>
          </div>
        </section>
        <button
          type="button"
          className="panel ml-auto flex items-center gap-2 rounded-full px-4 py-2 text-sm shadow-menu"
          aria-expanded={open}
          aria-label={t.workspaceSupport}
          onClick={() => setOpen(!open)}
        >
          <ListTodo size={16} />
          {t.workspaceSupport}
          {queue.activeCount === 0 && queue.byFilter("failed").length > 0 && (
            <span
              className="chip bg-status-danger-soft tabular-nums text-status-danger-fg"
              title={t.queueTabFailed}
            >
              {queue.byFilter("failed").length}
            </span>
          )}
          {queue.activeCount > 0 && (
            <span className="chip bg-status-running-soft tabular-nums text-status-running-fg">
              {queue.activeCount}
            </span>
          )}
        </button>
      </div>
    </SupportContext.Provider>
  );
}

export function WorkspaceAuxiliary({
  children,
  panel = "continuity",
}: { children: ReactNode; panel?: "continuity" | "context" }) {
  const host = useContext(SupportContext)[panel];
  return host ? createPortal(children, host) : null;
}
