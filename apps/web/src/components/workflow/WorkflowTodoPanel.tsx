"use client";

/**
 * 「下一步」待办面板：按类别列出确定性的待办，点样本跳到对应对象。
 *
 * 数据来源：`useQuery` 的 `["workflowTodo", projectId]` → `GET /api/projects/[projectId]/workflow/todo`
 * → 服务端 `lib/server/workflowGuide.ts` 的 `computeWorkflowTodo`；本组件不做过滤与统计，只排序和显示。
 * 状态集合：加载中（转圈）、失败（说「暂时不可用」，不冒充空态）、`not_started`（给创建/导入入口）、
 * 无可见待办（`no_pending` 是「还没有要处理的」，`completed` 才是真完成）、有待办（列表）。
 * 边界：只读展示，不创建任务、不改数据；`staleTime` 15 秒，面板开着也不会反复重扫。
 * 被 `apps/web/src/components/workflow/WorkflowGuidePanel.test.tsx` 按源码文本扫描：必须保留
 * `todo.isError`、`workflowTodoUnavailable`、`suppressedCount` 的调用形态。
 */
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import type { WorkflowTodoKind, WorkflowTodoResult } from "@markartland/shared";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, ListChecks, Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { EmptyState } from "./EmptyState";

/** 待办类型 → 文案 key；缺 key 时界面直接显示 `kind` 原文。 */
const TODO_LABELS: Record<WorkflowTodoKind, string> = {
  chapter_events_missing: "workflowGuideTodoChapterEvents",
  script_episode_storyboards_missing: "workflowGuideTodoEpisodeStoryboards",
  storyboard_image_missing: "workflowGuideTodoStoryboardImages",
  storyboard_generation_failed: "workflowGuideTodoStoryboardFailed",
  video_track_candidate_missing: "workflowGuideTodoTrackCandidates",
  video_track_generation_failed: "workflowGuideTodoTrackFailed",
  script_episodes_missing: "workflowGuideTodoEpisodes",
};

/**
 * 渲染待办面板。
 *
 * `onClose` 有值时右上角出现关闭按钮，点样本跳转后也会调用它。
 * 显示顺序不跟服务端 `kinds` 的产出顺序：失败类排最前（要处理坏结果），其次是主干缺失（剧本、分镜），
 * 最后才是还没生成的内容。
 */
export function WorkflowTodoPanel({
  projectId,
  onClose,
}: { projectId: string; onClose?: () => void }) {
  const { t } = useI18n();
  const router = useRouter();
  const todo = useQuery({
    queryKey: ["workflowTodo", projectId],
    queryFn: () => api<WorkflowTodoResult>(`/api/projects/${projectId}/workflow/todo`),
    staleTime: 15_000,
  });
  // 产品顺序（docs/designs/2026-08-12-工作流引导与续接定位.md）：失败类排最前，其次是主干缺失，
  // 最后是还没生成的内容。服务端按 `WORKFLOW_TODO_KINDS` 定长产出，顺序在这里重排。
  const priority: WorkflowTodoKind[] = [
    "storyboard_generation_failed",
    "video_track_generation_failed",
    "chapter_events_missing",
    "script_episodes_missing",
    "script_episode_storyboards_missing",
    "storyboard_image_missing",
    "video_track_candidate_missing",
  ];
  const kinds = [...(todo.data?.kinds ?? [])].sort(
    (a, b) => priority.indexOf(a.kind) - priority.indexOf(b.kind),
  );
  const hasItems = kinds.some((item) => item.count > 0);
  const label = (key: string) => (t as Record<string, string>)[key] ?? key;

  return (
    <section className="panel space-y-3 p-4" aria-label={t.workflowTodoTitle}>
      <div className="flex items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 text-14 font-medium text-fg-heading">
          <ListChecks className="h-4 w-4 text-accent-fg" />
          {t.workflowTodoTitle}
        </h2>
        {onClose && (
          <button type="button" className="btn-ghost btn-xs" onClick={onClose}>
            {t.cancel}
          </button>
        )}
      </div>
      <p className="text-12 text-fg-subtle">{t.uiTodoPriority}</p>
      {todo.isLoading ? (
        <div className="flex items-center justify-center py-8 text-fg-subtle">
          <Loader2 className="h-4 w-4 animate-spin" />
        </div>
      ) : todo.isError ? (
        <p className="rounded-lg border border-status-warning-border bg-status-warning-soft px-3 py-4 text-13 text-status-warning-fg">
          {t.workflowTodoUnavailable}
        </p>
      ) : todo.data?.stage === "not_started" ? (
        // 空项目不等于「全部完成」：给创建/导入入口，一次落到可操作的界面（D-007 修正新项目起步引导，
        // docs/designs/2026-09-21-product-review.md）。
        <EmptyState
          spec={{
            variant: "action",
            iconKey: "sparkles",
            titleKey: "workflowGuideStageNotStartedTitle",
            bodyKey: "workflowGuideStageNotStartedBody",
            primaryCta: {
              labelKey: "workflowGuideStageNotStartedEntry",
              href: `/p/${projectId}/novel`,
            },
          }}
        />
      ) : !hasItems ? (
        <EmptyState
          spec={{
            variant: todo.data?.stage === "no_pending" ? "education" : "celebratory",
            iconKey: "check",
            titleKey:
              todo.data?.stage === "no_pending"
                ? "workflowGuideStageNoPendingTitle"
                : "workflowGuideEmptyCelebratoryTitle",
            bodyKey:
              todo.data?.stage === "no_pending"
                ? "workflowGuideStageNoPendingBody"
                : "workflowGuideEmptyCelebratoryBody",
          }}
        />
      ) : (
        <div className="space-y-3">
          {/* 可见数为 0 但被 fast 模式压住的类别也要留一行，否则用户看不出自己跳过了什么。 */}
          {kinds.map((item) =>
            item.count > 0 || item.suppressedByTrackMode ? (
              <div key={item.kind} className="space-y-1">
                <div className="flex items-center justify-between gap-2 text-12">
                  <span className="text-fg-muted">{label(TODO_LABELS[item.kind])}</span>
                  <span className="chip tabular-nums text-fg-muted">{item.count}</span>
                </div>
                {item.suppressedByTrackMode && (
                  <p className="text-11 text-fg-subtle">
                    {label("workflowTodoSuppressed").replace(
                      "{count}",
                      String(item.suppressedCount),
                    )}
                  </p>
                )}
                {item.sample.slice(0, 5).map((sample) => (
                  <button
                    key={sample.id}
                    type="button"
                    className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-12 text-fg-muted hover:bg-hover-on-panel hover:text-fg"
                    onClick={() => {
                      router.push(sample.route.replace("/p/:projectId/", `/p/${projectId}/`));
                      onClose?.();
                    }}
                  >
                    <span className="truncate">{sample.label ?? sample.id}</span>
                    <ArrowRight className="h-3 w-3 shrink-0" />
                  </button>
                ))}
              </div>
            ) : null,
          )}
        </div>
      )}
    </section>
  );
}
