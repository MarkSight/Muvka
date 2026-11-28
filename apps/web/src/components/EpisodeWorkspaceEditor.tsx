"use client";

/**
 * 单集单产物（projectId + scriptEpisodeId + kind）的生产工作区编辑器：先读后改的 markdown 文档 +
 * 生成过程的实时显示。
 *
 * 数据通道：读 GET、写 PUT `/api/projects/{projectId}/episodes/{episodeId}/workspaces/{kind}`；实时文本
 * 来自 `lib/client/generationStream` 的三条订阅（真实 id 键、`ep#N` 占位键、前缀扫描），数据库仍是事实
 * 来源，流只是进行中的展示。
 * 边界：草稿、保存三态与渲染排版归 `MarkdownEditor`；「生成拍摄计划」入口归
 * `CreativeDocumentGenerateButton`；本组件只做查询、保存与流选择。
 * 状态集合：loading（`LoadingPanel`）、无内容（空串交给编辑器显示空态）、保存中（编辑器禁用）、生成中
 * （编辑器显示流文本且不给编辑入口）。保存失败走反馈条（409 版本冲突有专用三语文案并失效重取）。
 * 响应式：`min-h-[55vh]` 随容器宽度。动画：无自有动画。
 * 不变量：保存带 `expectedVersion`（读到的版本号）；编辑器 key 由 episodeId + kind 决定，切集或切产物即
 * 重建，不会把上一份草稿带过去。
 */

import { CreativeDocumentGenerateButton } from "@/components/CreativeDocumentGenerateButton";
import { MarkdownEditor } from "@/components/MarkdownEditor";
import { LoadingPanel } from "@/components/StageLoadingShell";
import { NextAction, ProductionStep, nextStepLabel } from "@/components/production/ProductionStep";
import { api } from "@/lib/api";
import { useEpisodeWorkspace } from "@/lib/client/episodeWorkspace";
import {
  isStreaming,
  useGenerationStream,
  useGenerationStreamsByPrefix,
} from "@/lib/client/generationStream";
import { useFeedbackStore } from "@/lib/feedback/feedbackStore";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQueryClient } from "@tanstack/react-query";

/** 把产物种类翻成标题；未知种类原样显示（不隐藏、不猜测）。 */
function workspaceHeading(kind: string, t: ReturnType<typeof useI18n>["t"]) {
  switch (kind) {
    case "shooting_plan":
      return t.shootingPlan;
    case "asset_list":
      return t.assetList;
    case "storyboard_table":
      return t.storyboardTable;
    case "storyboard_panel":
      return t.storyboardPanel;
    case "video_tracks":
      return t.videoTracks;
    default:
      return kind;
  }
}

/**
 * 渲染一集、一种产物的工作区文档。
 *
 * 正文是查询结果，编辑草稿在 `MarkdownEditor` 内部：保存失败时编辑器留在编辑态保留草稿（错误提示由
 * 全局 mutation onError 上报），保存成功后失效查询键并以服务端版本重建。
 * `episodeNumber` 可选：给了才会额外订阅 `ep#N` 占位流键——桥接还没把集号解析成真实 id 时，先出的增量
 * 文本挂在这个键上，不订阅就会丢前几段。
 */
export function EpisodeWorkspaceEditor({
  projectId,
  episodeId,
  kind,
  episodeNumber,
  onPrepareImages,
}: {
  projectId: string;
  episodeId: string;
  kind: string;
  /** 人读的集号（EP3 就是 3）。给了才会额外订阅 `ep#N` 占位流键，见组件说明。 */
  episodeNumber?: number;
  onPrepareImages?: () => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const queryKey = ["episode-workspace", projectId, episodeId, kind];
  const workspace = useEpisodeWorkspace(projectId, episodeId, kind);

  const save = useMutation({
    // 没读到旧数据时给 0：与库里的版本不一致就会被拒绝，不会静默覆盖。
    mutationFn: (content: string) =>
      api(`/api/projects/${projectId}/episodes/${episodeId}/workspaces/${kind}`, {
        method: "PUT",
        json: { content, expectedVersion: workspace.data?.workspace?.version ?? 0 },
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey });
    },
    onError: (error) => {
      if (error instanceof Error && error.message === "version_conflict") {
        // 409 = 内容在别的窗口被更新。失效本键拿回最新版本号，重试才不会在 staleTime 内一直带着旧
        // expectedVersion 再撞 409；编辑器 key 不含版本号，草稿留在原地不自动覆盖，由用户核对后再存。
        queryClient.invalidateQueries({ queryKey });
        useFeedbackStore.getState().notify({
          tone: "error",
          message: t.versionConflict,
          mergeKey: "episode-workspace-save",
        });
        return;
      }
      // 本地 onError 会覆盖 defaultOptions 的全局兜底（AppProviders），非冲突错误按同一口径上报。
      useFeedbackStore.getState().notify({
        tone: "error",
        message: error instanceof Error ? error.message : "An unexpected error occurred",
        mergeKey: "mutation-error",
      });
    },
  });

  // 拍摄计划由 Agent 流式产出，键有三种形态：解析后的真实 id（首选）、ep#N 占位键（解析前先出的增量）、
  // 前缀扫描兜住的其它变体键（例如 surface）；三条都订阅，取信息量最大的一条显示。
  const streamById = useGenerationStream(
    kind === "shooting_plan" ? `shooting_plan:${episodeId}` : null,
  );
  const streamByNum = useGenerationStream(
    kind === "shooting_plan" && episodeNumber != null ? `shooting_plan:ep#${episodeNumber}` : null,
  );
  // 前缀订阅只在拍摄计划时生效；其它产物给一个不会命中的前缀，避免白订阅。
  const allShootingPlanStreams = useGenerationStreamsByPrefix(
    kind === "shooting_plan" ? "shooting_plan:" : "__none__:",
  );
  // 选流的优先级：真实 id → ep#N → 前缀里的活动流；只要有一份非空就先显示它，避免空白。
  const stream = (() => {
    if (isStreaming(streamById) || streamById) return streamById;
    if (isStreaming(streamByNum) || streamByNum) return streamByNum;
    // 兜底：任意一条正在流的拍摄计划切片。
    const active = allShootingPlanStreams.find(
      (s) => isStreaming(s) && (!onPrepareImages || s.key === "shooting_plan:surface"),
    );
    return active ?? null;
  })();

  if (workspace.isLoading) {
    return <LoadingPanel label={t.loading} className="min-h-[55vh]" />;
  }
  if (onPrepareImages && workspace.isError) {
    return (
      <ProductionStep step={2} title={t.productionStepReadError}>
        <NextAction label={t.retry} onClick={() => void workspace.refetch()} />
      </ProductionStep>
    );
  }
  const content = workspace.data?.workspace?.content ?? "";

  return (
    <MarkdownEditor
      key={`${episodeId}-${kind}`}
      content={content}
      heading={workspaceHeading(kind, t)}
      saving={save.isPending}
      onSave={({ content }) => save.mutateAsync(content)}
      heightClass="min-h-[55vh]"
      mentionProjectId={projectId}
      streaming={stream ? { text: stream.text, active: isStreaming(stream) } : undefined}
      viewHeader={
        onPrepareImages && (
          <ProductionStep step={2} title={t.productionPlanScenes}>
            {isStreaming(stream) ? (
              <output>{t.generating}</output>
            ) : content.trim() ? (
              <NextAction label={t.productionMaterialImages} onClick={onPrepareImages} />
            ) : (
              <CreativeDocumentGenerateButton
                projectId={projectId}
                episodeId={episodeId}
                target="shooting_plan"
                label={nextStepLabel(t, t.productionGeneratePlan)}
                variant="primary"
              />
            )}
          </ProductionStep>
        )
      }
      viewToolbar={
        // 只在拍摄计划、正文为空且没有流时给生成入口——有内容时重生成会覆盖，交给别的入口。
        !onPrepareImages &&
        kind === "shooting_plan" &&
        !content.trim() &&
        !isStreaming(stream) && (
          <CreativeDocumentGenerateButton
            projectId={projectId}
            episodeId={episodeId}
            target="shooting_plan"
          />
        )
      }
      toolbar={
        <span className="text-12 text-fg-subtle">v{workspace.data?.workspace?.version ?? 0}</span>
      }
    />
  );
}
