"use client";

/**
 * 工作区右下角的辅助面板宿主：一个悬浮按钮加一块分页面板，并给页面留两个 portal 挂载点。
 *
 * 数据来源：只读 `useTaskQueue(projectId)` 的计数做角标；面板里的队列组件、续接横幅、待办面板各自取数。
 * 边界：宿主只管开关、分页与挂载点，不取业务数据；`WorkspaceAuxiliary` 把子节点送进挂载点。
 * 状态集合：收起与展开；五个分页 `tasks`/`resume`/`todo`/`context`/`continuity`。
 * 角标一次只显示一类：有任务在跑显示运行数（`queue.activeCount`，带「N 个进行中的任务」说明），全都跑完且
 * 还有失败才显示失败数。可折叠成右下角的小圆点（有进行中任务时圆点带运行色），折叠状态记在
 * localStorage（读写都包 try/catch），折叠后不占页面底部空间。
 * 响应式：面板宽 `min(36rem, 100vw - 1.5rem)`、高不超过 `100dvh - 6rem`，窄屏不溢出。动画：无。
 * 被 `apps/web/src/app/p/[projectId]/layout.integration.test.tsx` 按源码文本扫描：必须保留
 * `<GlobalQueueWidget … embedded />` 与 `<ResumeRecapBanner … />` 的调用形态。
 */
import { GlobalQueueWidget } from "@/components/queue/GlobalQueueWidget";
import { ResumeRecapBanner } from "@/components/queue/ResumeRecapBanner";
import { useTaskQueue } from "@/lib/client/taskQueueStore";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import { ListTodo, Minus, X } from "lucide-react";
import { type ReactNode, createContext, useContext, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ContinueBanner } from "./ContinueBanner";
import { WorkflowTodoPanel } from "./WorkflowTodoPanel";

/** 折叠状态的 per-viewer 记忆键；只是个人偏好，读写失败（隐私模式、被屏蔽）时按未折叠处理。 */
const COLLAPSED_STORAGE_KEY = "mal.workspaceSupport.collapsed";

type Panel = "resume" | "tasks" | "todo" | "continuity" | "context";
/** 两个 portal 挂载点：页面把连续性面板与「页面信息」内容投递到这里。 */
const SupportContext = createContext<{
  continuity: HTMLElement | null;
  context: HTMLElement | null;
}>({ continuity: null, context: null });

/**
 * 辅助信息统一的宿主：队列、续接、待办、连续性、页面信息共用一块面板。
 *
 * 分页用 `hidden` 隐藏而不是卸载：关掉再打开既不会把已读的回执重新弹出来，也不会丢掉正在编辑的设置草稿。
 * `requestedTodo` 由布局的待办入口置位，打开面板并切到待办页后立即回调 `onTodoHandled` 复位。
 */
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
  // 初始值固定为未折叠，挂载后再读存储，避免服务端渲染与客户端首帧不一致。
  const [collapsed, setCollapsed] = useState(false);
  const [panel, setPanel] = useState<Panel>("tasks");
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const [contextHost, setContextHost] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    try {
      setCollapsed(window.localStorage.getItem(COLLAPSED_STORAGE_KEY) === "1");
    } catch {
      // 存储不可用：保持未折叠。
    }
  }, []);
  const changeCollapsed = (next: boolean) => {
    setCollapsed(next);
    try {
      window.localStorage.setItem(COLLAPSED_STORAGE_KEY, next ? "1" : "0");
    } catch {
      // 存储不可用：本次会话内仍然生效，只是不记住。
    }
  };
  useEffect(() => {
    if (requestedTodo) {
      // 待办入口要求打开面板时必须可见，顺带展开（不改写记住的偏好）。
      setCollapsed(false);
      setOpen(true);
      setPanel("todo");
      onTodoHandled();
    }
  }, [requestedTodo, onTodoHandled]);
  useEffect(() => {
    if (!open) return;
    // 有模态对话框开着时 Esc 归对话框处理，别顺手把辅助面板也关了。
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
      <div className="project-support-controls fixed bottom-3 right-3 z-40 max-w-[calc(100vw-1.5rem)]">
        <section
          hidden={!open}
          aria-label={t.workspaceSupport}
          className="panel mb-2 flex max-h-[calc(100dvh-6rem)] w-[min(36rem,calc(100vw-1.5rem))] flex-col overflow-hidden shadow-drawer"
        >
          <header className="flex shrink-0 items-center justify-between border-b border-line p-3">
            <h2 className="text-14 font-medium text-fg-heading">{t.workspaceSupport}</h2>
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
              <p className="text-12 text-fg-subtle">{t.workspaceResumeEmpty}</p>
              <ContinueBanner projectId={projectId} entryStageId={entryStageId} />
              <ResumeRecapBanner projectId={projectId} />
            </div>
            <div hidden={panel !== "todo"}>
              <WorkflowTodoPanel projectId={projectId} onClose={() => setOpen(false)} />
            </div>
            <div hidden={panel !== "context"}>
              <div ref={setContextHost} className="support-continuity-slot" />
              <p className="support-continuity-empty text-14 text-fg-subtle">{t.empty}</p>
            </div>
            <div hidden={panel !== "continuity"}>
              <div ref={setHost} className="support-continuity-slot" />
              <p className="support-continuity-empty text-14 text-fg-subtle">
                {t.workspaceContinuityEmpty}
              </p>
            </div>
          </div>
        </section>
        {collapsed && !open ? (
          <button
            type="button"
            className="ml-auto flex h-11 w-11 items-center justify-center rounded-full"
            aria-label={t.workspaceSupportExpand}
            title={t.workspaceSupportExpand}
            onClick={() => changeCollapsed(false)}
          >
            {/* 按钮本体是 44px 透明热区（DESIGN D-018），可见的 24px 圆点由内层承担。 */}
            <span className="panel flex h-6 w-6 items-center justify-center rounded-full shadow-menu">
              <span
                className={`h-2.5 w-2.5 rounded-full ${
                  queue.activeCount > 0 ? "bg-status-running" : "bg-fg-subtle"
                }`}
              />
            </span>
          </button>
        ) : (
          <div className="flex items-center justify-end gap-1">
            <button
              type="button"
              className="btn-ghost btn-sm rounded-full"
              aria-label={t.workspaceSupportCollapse}
              title={t.workspaceSupportCollapse}
              onClick={() => {
                setOpen(false);
                changeCollapsed(true);
              }}
            >
              <Minus size={14} />
            </button>
            <button
              type="button"
              className="project-support-key panel flex items-center gap-2 rounded-full px-4 py-2 text-13 shadow-menu"
              aria-expanded={open}
              aria-label={t.workspaceSupport}
              title={t.workspaceSupport}
              onClick={() => setOpen(!open)}
            >
              <ListTodo size={16} />
              <span className="project-support-label">{t.workspaceSupport}</span>
              {queue.activeCount === 0 && queue.byFilter("failed").length > 0 && (
                <span
                  className="chip bg-status-danger-soft tabular-nums text-status-danger-fg"
                  title={t.queueTabFailed}
                >
                  {queue.byFilter("failed").length}
                </span>
              )}
              {queue.activeCount > 0 && (
                <span
                  className="chip bg-status-running-soft tabular-nums text-status-running-fg"
                  title={interpolateMessage(t.workspaceSupportActiveTasks, {
                    count: queue.activeCount,
                  })}
                  aria-label={interpolateMessage(t.workspaceSupportActiveTasks, {
                    count: queue.activeCount,
                  })}
                >
                  {queue.activeCount}
                </span>
              )}
            </button>
          </div>
        )}
      </div>
    </SupportContext.Provider>
  );
}

/**
 * 把 `children` 投递到宿主面板的挂载点（`continuity` 或 `context`）；挂载点还没就绪时返回 null。
 *
 * 必须放在 `WorkspaceSupport` 内部使用。分页被 `hidden` 藏着时 portal 依然挂着，里面的组件继续持有状态。
 */
export function WorkspaceAuxiliary({
  children,
  panel = "continuity",
}: { children: ReactNode; panel?: "continuity" | "context" }) {
  const host = useContext(SupportContext)[panel];
  return host ? createPortal(children, host) : null;
}
