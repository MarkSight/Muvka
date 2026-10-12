"use client";

/**
 * 脚本页的固定标签工作区：每个标签渲染一份 markdown 文档，也支持挂载自带内容的标签。
 *
 * UI owner：工作区标签条与文档编辑区。标签集合由 `script/page.tsx` 传入，本组件不决定有哪些标签；
 * 非文档标签（`children`）的内容归各自面板 owner。
 * 数据通道：查询键 `["workspace", projectId, active]` → GET `/api/projects/{projectId}/workspaces/{kind}`；
 * 保存走同路径 PUT，带上读到的 `version` 做乐观锁；`skeleton`/`strategy` 两档另订阅
 * `${kind}:${projectId}` 的生成流，流里的文字只是实时展示，落库仍以保存结果为准。
 * 渲染状态：loading（`LoadingPanel`）、error（读失败给重试面板）、生成中（有活跃流）、正常读写。
 * 响应式：标签条与编辑区随容器宽度伸缩，无断点分支；无动画。
 * 不变量：被 `apps/web/src/app/p/[projectId]/progressiveLoading.test.ts` 与
 * `apps/web/src/app/resultVisualSystem.test.ts` 按源码文本扫描：必须保留 `workspace.isLoading`
 * 分支、`LoadingPanel` 的导入与调用、以及渲染的 `<MarkdownEditor`。
 */
import { CreativeDocumentGenerateButton } from "@/components/CreativeDocumentGenerateButton";
import { MarkdownEditor } from "@/components/MarkdownEditor";
import { SkeletonGenerationActivity } from "@/components/SkeletonGenerationActivity";
import { SkeletonSegmentReader } from "@/components/SkeletonSegmentReader";
import { LoadingPanel } from "@/components/StageLoadingShell";
import { api } from "@/lib/api";
import { isStreaming, useGenerationStream } from "@/lib/client/generationStream";
import type { TaskLike } from "@/lib/client/taskButtons";
import { tasksQueryKey } from "@/lib/client/taskQueueStore";
import { useWorkspaceTaskRefresh } from "@/lib/client/workspaceTaskRefresh";
import { useFeedbackStore } from "@/lib/feedback/feedbackStore";
import { useI18n } from "@/lib/i18n/provider";
import { skeletonProgress } from "@/lib/skeletonProgress";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useRef, useState } from "react";

/** 有实时生成流的工作区档位，键为 `${kind}:${projectId}`；其余档位只有手动保存。 */
const STREAMED_WORKSPACE_KINDS = new Set(["skeleton", "strategy"]);

/** 工作区接口下发的行视图，字段与 `scriptWorkspaces` 列一一对应。 */
interface Workspace {
  id: string;
  /** 档位，取值 `skeleton` / `strategy` / `clip_plan`；本组件只透传给接口。 */
  kind: string;
  /** markdown 正文；`""` 表示还没保存过任何内容，不是读取失败。 */
  content: string;
  structured?: Record<string, unknown>;
  /** 乐观锁版本号，每次覆盖保存递增；保存时回传读到的值，冲突由服务端返回 409。 */
  version: number;
  /** 库列 `updated_at` 的原始整数，本组件不读，仅随接口形状保留。 */
  updatedAt: number;
}

/** 一个标签位。带 `children` 的标签不查工作区文档，直接渲染子节点。 */
type WorkspaceTab = {
  kind: string;
  label: string;
  children?: ReactNode;
};

/**
 * 渲染工作区标签条与当前标签的文档编辑区。
 *
 * 切换标签不销毁编辑状态：未保存草稿按 `${projectId}:${kind}` 存在 ref 里，切回来仍在编辑态；
 * 保存成功清草稿，保存失败保留草稿与编辑态（`WorkspaceTabs.test.tsx` 守住这三条）。
 * 读失败时不给可编辑的空文档，只给重试入口，避免把「读不到」误当成「文档为空」再覆盖保存。
 */
export function WorkspaceTabs({
  projectId,
  tabs,
}: {
  projectId: string;
  tabs: WorkspaceTab[];
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  // 骨架 / 策略生成任务结束后失效文档查询，页面不再停在旧版本。
  useWorkspaceTaskRefresh(projectId);
  const first = tabs[0]?.kind ?? "";
  const [active, setActive] = useState(first);
  const activeTab = tabs.find((tab) => tab.kind === active) ?? tabs[0];
  const isWorkspaceTab = !activeTab?.children;

  // 未保存草稿在标签切换后仍要能用；键带 `projectId`，草稿不会跨项目。
  // 保存成功清这一条，保存失败保留（编辑器停在被拒绝的内容上，用户可改后重提）。
  const draftsRef = useRef(new Map<string, { draft: string; editing: boolean }>());
  const [, setDraftVersion] = useState(0);
  const draftKey = `${projectId}:${active}`;
  const touchDrafts = () => setDraftVersion((version) => version + 1);

  const workspace = useQuery({
    queryKey: ["workspace", projectId, active],
    queryFn: () =>
      api<{ workspace: Workspace | null }>(`/api/projects/${projectId}/workspaces/${active}`),
    enabled: isWorkspaceTab,
    // 生成流是预览，目录只认已保存检查点；刷新间隔与任务列表一致。
    refetchInterval: () =>
      active === "skeleton" &&
      (queryClient.getQueryData<{ tasks: TaskLike[] }>(tasksQueryKey(projectId))?.tasks ?? []).some(
        (task) =>
          (task.state === "pending" || task.state === "running") &&
          task.type === "creative_document_generation" &&
          task.payload?.target === "skeleton",
      )
        ? 1500
        : false,
  });

  const save = useMutation({
    // 回传当前读到的版本号；还没有文档时按 0 提交，与首次保存写 `version = 0` 对齐。
    mutationFn: (content: string) =>
      api(`/api/projects/${projectId}/workspaces/${active}`, {
        method: "PUT",
        json: { content, expectedVersion: workspace.data?.workspace?.version ?? 0 },
      }),
    onSuccess: () => {
      draftsRef.current.delete(draftKey);
      queryClient.invalidateQueries({ queryKey: ["workspace", projectId, active] });
    },
    onError: (error) => {
      const raw = error instanceof Error ? error.message : null;
      // 来源锁拒绝（409 skeleton_source_locked）翻成可读提示，其余保持既有语义。
      const message =
        raw === "skeleton_source_locked"
          ? t.skeletonSourceLockedHint
          : (raw ?? t.failedToSaveWorkspace);
      useFeedbackStore.getState().notify({ tone: "error", message, mergeKey: "workspace-save" });
    },
  });

  // 流键与写入方（生成任务）约定为 `${kind}:${projectId}`；非流式档位传 null 不订阅。
  const stream = useGenerationStream(
    isWorkspaceTab && STREAMED_WORKSPACE_KINDS.has(active) ? `${active}:${projectId}` : null,
  );
  // 骨架生成期间来源被锁（D-004）：横幅提示 + 保存失败映射；硬保证在服务端写入命令里。
  const tasks = useQuery({
    queryKey: tasksQueryKey(projectId),
    queryFn: () => api<{ tasks: TaskLike[] }>(`/api/projects/${projectId}/tasks`),
    refetchInterval: (query) =>
      (query.state.data?.tasks ?? []).some(
        (task) => task.state === "pending" || task.state === "running",
      )
        ? 1500
        : false,
  });
  const skeletonGenerating = (tasks.data?.tasks ?? []).some(
    (task) =>
      (task.state === "pending" || task.state === "running") &&
      task.type === "creative_document_generation" &&
      task.payload?.target === "skeleton",
  );
  const content = workspace.data?.workspace?.content ?? "";
  const progress =
    active === "skeleton" ? skeletonProgress(workspace.data?.workspace?.structured) : null;
  const cached = draftsRef.current.get(draftKey);
  const live = active === "skeleton" ? stream?.live : undefined;
  const streamText =
    live?.preview && isStreaming(stream)
      ? [stream?.text, live.preview].filter(Boolean).join("\n\n")
      : (stream?.text ?? "");
  const savedStages = live?.stage.saved;
  useEffect(() => {
    if (active === "skeleton" && savedStages !== undefined && savedStages !== progress?.saved) {
      void queryClient.invalidateQueries({ queryKey: ["workspace", projectId, active] });
    }
  }, [active, projectId, queryClient, savedStages, progress?.saved]);
  const generating = isStreaming(stream) || (active === "skeleton" && skeletonGenerating);
  const viewToolbar = (!content.trim() || progress?.completed === false) && !generating && (
    <CreativeDocumentGenerateButton
      projectId={projectId}
      target={active as "skeleton" | "strategy"}
      label={progress?.completed === false ? t.continueSkeletonGeneration : undefined}
    />
  );
  const toolbar = (
    <span className="text-12 text-fg-subtle">
      v{workspace.data?.workspace?.version ?? 0}
      {progress &&
        !progress.completed &&
        ` · ${t.skeletonGenerationProgress.replace("{saved}", String(progress.saved)).replace("{total}", String(progress.total))}`}
    </span>
  );

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-1 border-b border-line">
        {tabs.map((tab) => (
          <button
            type="button"
            key={tab.kind}
            className={`tab rounded-full ${active === tab.kind ? "tab-active" : ""}`}
            onClick={() => setActive(tab.kind)}
          >
            {tab.label}
          </button>
        ))}
      </div>
      {activeTab?.children ??
        (workspace.isError ? (
          // 读失败不等于文档为空：这里不给可编辑编辑器，也不给生成入口，只给重试；
          // 上一次的缓存内容也不放出来，避免拿旧版本接着编辑再覆盖回去。
          <div
            className="panel min-h-[60vh] space-y-3 p-4"
            data-testid="workspace-load-error"
            role="alert"
          >
            <p className="text-14 text-status-warning-fg">{t.failedToLoadWorkspace}</p>
            <button
              type="button"
              className="btn-ghost btn-sm"
              onClick={() => void workspace.refetch()}
            >
              {t.retry}
            </button>
          </div>
        ) : workspace.isLoading ? (
          <LoadingPanel label={t.loading} className="min-h-[60vh]" />
        ) : (
          <>
            {live && (isStreaming(stream) || live.reasoning) && (
              <SkeletonGenerationActivity live={live} active={isStreaming(stream)} />
            )}
            {active === "skeleton" && skeletonGenerating && (
              <p className="text-12 text-status-warning-fg" data-testid="skeleton-source-lock-hint">
                {t.skeletonSourceLockedHint}
              </p>
            )}
            {active === "skeleton" &&
            !cached?.editing &&
            (content.trim() || (live && generating)) ? (
              <SkeletonSegmentReader
                key={`${projectId}-${active}`}
                content={content}
                structured={workspace.data?.workspace?.structured}
                heading={activeTab?.label}
                generating={generating}
                live={live}
                preview={content.trim() ? (live?.preview ?? "") : streamText}
                toolbar={toolbar}
                viewToolbar={viewToolbar}
                onEdit={() => {
                  draftsRef.current.set(draftKey, { draft: content, editing: true });
                  touchDrafts();
                }}
              />
            ) : (
              <MarkdownEditor
                // 换文档就重挂载：标题输入、改写档位等组件内状态不跨档位保留（正文草稿由 draftState 承接）。
                key={`${projectId}-${active}`}
                content={content}
                heading={activeTab?.label}
                saving={save.isPending}
                onSave={({ content }) => save.mutateAsync(content)}
                heightClass="min-h-[60vh]"
                draftState={{
                  value: cached?.draft ?? "",
                  editing: cached?.editing ?? false,
                  onChange: (value) => {
                    draftsRef.current.set(draftKey, { draft: value, editing: true });
                    touchDrafts();
                  },
                  // 进入编辑态时先落一条草稿（哪怕内容还没变），退出编辑态即丢弃该档草稿。
                  onEditingChange: (editing) => {
                    if (editing) {
                      draftsRef.current.set(draftKey, {
                        draft: cached?.draft ?? "",
                        editing: true,
                      });
                    } else {
                      draftsRef.current.delete(draftKey);
                    }
                    touchDrafts();
                  },
                }}
                streaming={stream ? { text: streamText, active: isStreaming(stream) } : undefined}
                // 分段草稿保留已保存正文，续生成交给宿主检查点；完整文档仍不提供覆盖生成。
                viewToolbar={viewToolbar}
                toolbar={toolbar}
              />
            )}
          </>
        ))}
    </div>
  );
}
