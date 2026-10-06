"use client";

/**
 * 画布页的 owner：一个剧集（promo 模式下是一个片段）一张无限画布。
 *
 * 两种形态由项目类型分叉：`game_promo` 走 `PromoCanvasPage`（左侧片段选择栏 + 画布），其它项目
 * 走 `LegacyCanvasPage`（剧集下拉 + 画布）。项目类型查询未返回时按非 game_promo 处理，先渲染
 * legacy 形态，类型到了再切换。
 * 数据通道：项目查询决定走哪条分支，剧集查询供两边的选择器；promo 模式再按片段各开一个
 * summary 查询，一次并发取 storyboards 与 tracks 的摘要。本页不订 SSE——画布节点的实时内容由
 * `InfiniteCanvas` 自己订阅。
 * 状态集合：loading（骨架，超过 10 秒追加「仍在加载」与重试）、empty（没有剧集时给 `EmptyState`，文案 `t.noEpisodes`）、等待自动选中
 * （`episodeId` 还为空时渲染 `null`，避免闪一下空画布）。
 * 响应式：没有断点分支。表头用 `flex-wrap` 保证窄视口换行而不是被裁掉，画布吃掉剩余高度
 * （`h-[calc(100vh-3rem)]`）；promo 模式的左栏固定 16rem。
 * 动画：`transition-colors` 与 骨架的 `animate-pulse`，无其它常驻动画。
 * 不变量：被 `apps/web/src/app/p/[projectId]/episodeSelectLayout.test.ts` 按源码文本扫描——表头必须
 * 保留 `flex flex-wrap items-center gap-x-3 gap-y-2`，必须渲染 `<EpisodeSelect>`，且不得手写剧集
 * 选择器的固定宽度（历史 tripwire 锁过的两个宽度类名都已废弃，宽度归 `EpisodeSelect` 自己）。
 */

import type { EpisodeSummary } from "@/components/EpisodeScriptsPanel";
import { EpisodeSelect } from "@/components/EpisodeSelect";
import { MediaPreview, useProjectRatio } from "@/components/MediaPreview";
import { InfiniteCanvas } from "@/components/canvas/InfiniteCanvas";
import { PageToolbar } from "@/components/shell/PageToolbar";
import { EmptyState } from "@/components/workflow/EmptyState";
import { api } from "@/lib/api";
import { activeOnlyQueryRefetchInterval } from "@/lib/client/polling";
import type { Dict } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import { isActiveGenerationState } from "@markartland/shared/enums";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";

interface PromoCanvasSummary {
  storyboards: Array<{
    imagePath: string | null;
    generationState: string;
  }>;
  tracks: Array<{
    state: string;
    selectedCandidateId: string | null;
  }>;
}

/** promo 画布左侧选择栏的完成度五态；`draft` 与 `ready` 共用「就绪」文案。 */
type ClipCompletionState = "draft" | "processing" | "ready" | "done" | "blocked";

/**
 * 片段在画布选择栏里的完成度，按固定优先级判定：
 *
 * 1. 抽取失败或剧集带 `errorReason` → `blocked`，压过其它一切信号，失败不被进行中的状态掩盖；
 * 2. 已有 track 且全部 `succeeded` → `done`（至少要有一条，否则空列表也算完成）；
 * 3. 剧集或任一 track 在活动生成态 → `processing`；
 * 4. 抽取成功 → `ready`，其余都是 `draft`。
 */
function clipCompletionState(
  episode: Pick<EpisodeSummary, "extractState" | "errorReason">,
  summary?: PromoCanvasSummary,
): ClipCompletionState {
  if (episode.errorReason || episode.extractState === "failed") return "blocked";
  const tracks = summary?.tracks ?? [];
  if (tracks.length > 0 && tracks.every((track) => track.state === "succeeded")) return "done";
  if (
    isActiveGenerationState(episode.extractState) ||
    tracks.some((track) => isActiveGenerationState(track.state))
  ) {
    return "processing";
  }
  return episode.extractState === "succeeded" ? "ready" : "draft";
}

/** 完成度文案：五种状态只用四个标签，`ready` 与 `draft` 都显示「就绪」，区分靠徽标颜色。 */
function clipCompletionLabel(t: Dict, state: ClipCompletionState): string {
  if (state === "blocked") return t.state_failed;
  if (state === "processing") return t.state_generating;
  if (state === "done") return t.state_succeeded;
  return t.ready;
}

/** 加载超过此时长仍未返回，就提示「仍在加载」并给重试入口（毫秒）。 */
const SLOW_LOADING_MS = 10_000;

/**
 * 重试剧集查询：先取消仍挂起的请求再强制重取。
 * 挂起中的 `refetch()` 会复用同一个 promise，不会发出新请求，重试按钮就成了摆设；
 * 先 `cancelQueries` 丢弃旧请求，`cancelRefetch: true` 保证随后一定发新请求。
 */
function useRetryEpisodes(
  projectId: string,
  refetch: (opts: { cancelRefetch: boolean }) => unknown,
) {
  const queryClient = useQueryClient();
  return () => {
    void queryClient
      .cancelQueries({ queryKey: ["episodes", projectId] })
      .then(() => refetch({ cancelRefetch: true }));
  };
}

/**
 * 剧集列表加载占位：先给骨架，超过 `SLOW_LOADING_MS` 仍未返回时追加说明与重试按钮。
 * 重试只重新触发剧集查询（`onRetry`），不改查询本身；计时随组件卸载清理。
 */
function CanvasLoadingPanel({ onRetry }: { onRetry: () => void }) {
  const { t } = useI18n();
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), SLOW_LOADING_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div className="panel flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6">
      <div
        data-testid="canvas-loading-skeleton"
        className="h-full min-h-24 w-full animate-pulse rounded-xl bg-surface"
        aria-hidden="true"
      />
      <p className="text-14 text-fg-muted">{slow ? t.canvasStillLoading : t.loading}</p>
      {slow && (
        <button type="button" className="btn btn-secondary" onClick={onRetry}>
          {t.retry}
        </button>
      )}
    </div>
  );
}

/**
 * 画布页入口：先看项目类型决定渲染哪个形态。
 *
 * 类型查询未返回时按非 game_promo 处理（走 legacy 形态），所以 game_promo 项目首帧会先看到
 * 剧集下拉的版本，项目类型到位后才换成片段选择栏。两个分支各自维护查询，不做预渲染。
 */
export default function CanvasPage() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();
  const project = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => api<{ project: { projectType: string } }>(`/api/projects/${projectId}`),
  });

  if (project.data?.project.projectType === "game_promo") {
    return <PromoCanvasPage projectId={projectId} />;
  }

  return <LegacyCanvasPage projectId={projectId} />;
}

/**
 * 普通项目的画布形态：顶部剧集下拉 + 一张画布。
 *
 * 没有选中剧集时自动选第一集（只在 `episodeId` 还为空时执行，用户的选择不会被覆盖）；
 * 剧集列表在活动抽取期间按 8s 轮询，用来刷新完成度。
 */
function LegacyCanvasPage({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const ratio = useProjectRatio(projectId);
  const [episodeId, setEpisodeId] = useState<string | null>(null);

  const episodes = useQuery({
    queryKey: ["episodes", projectId],
    queryFn: () => api<{ episodes: EpisodeSummary[] }>(`/api/projects/${projectId}/episodes`),
    refetchInterval: activeOnlyQueryRefetchInterval<{ episodes: EpisodeSummary[] }>(
      8000,
      (data) => data?.episodes,
    ),
  });
  const retryEpisodes = useRetryEpisodes(projectId, episodes.refetch);
  const rows = episodes.data?.episodes ?? [];

  useEffect(() => {
    // 只在还没选过剧集时自动选第一集；`rows` 每轮轮询都是新数组，所以判断要看 `episodeId`
    if (!episodeId && rows.length > 0) setEpisodeId(rows[0]?.id ?? null);
  }, [rows, episodeId]);

  return (
    <div className="flex h-[calc(100vh-3rem)] flex-col gap-3">
      <PageToolbar title={t.canvas} bleed className="shrink-0">
        {rows.length > 0 && (
          <EpisodeSelect
            value={episodeId ?? ""}
            onChange={setEpisodeId}
            ariaLabel={t.selectEpisode}
            episodes={rows}
          />
        )}
      </PageToolbar>

      {episodes.isLoading ? (
        <CanvasLoadingPanel onRetry={retryEpisodes} />
      ) : rows.length === 0 ? (
        <EmptyState
          spec={{
            variant: "action",
            iconKey: "action",
            titleKey: "workflowEmptyScriptTitle",
            bodyKey: "noEpisodes",
          }}
        />
      ) : !episodeId ? null : (
        // key 用剧集 id：换剧集时整块重建画布，不残留上一集的选中与视口
        <div className="min-h-0 flex-1">
          <InfiniteCanvas
            key={episodeId}
            projectId={projectId}
            episodeId={episodeId}
            ratio={ratio}
          />
        </div>
      )}
    </div>
  );
}

/**
 * 宣发项目的画布形态：左侧片段选择栏（缩略图 + 完成度徽标）+ 右侧画布。
 *
 * 每个片段一个 summary 查询（storyboards 与 tracks 各一次请求，并发），`useQueries` 的结果数组与
 * `rows` 按下标一一对应；缩略图取该片段第一条有图的 storyboard。两类查询都在活动生成时轮询，
 * 所以选择栏的完成度会自己往前走。
 */
function PromoCanvasPage({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const ratio = useProjectRatio(projectId);
  const [episodeId, setEpisodeId] = useState<string | null>(null);

  const episodes = useQuery({
    queryKey: ["episodes", projectId],
    queryFn: () => api<{ episodes: EpisodeSummary[] }>(`/api/projects/${projectId}/episodes`),
    refetchInterval: activeOnlyQueryRefetchInterval<{ episodes: EpisodeSummary[] }>(
      8000,
      (data) => data?.episodes,
    ),
  });
  const retryEpisodes = useRetryEpisodes(projectId, episodes.refetch);
  const rows = episodes.data?.episodes ?? [];
  const summaries = useQueries({
    // 每片段一个查询，`view=summary` 只取缩略图与完成度需要的字段；结果顺序与 rows 对齐
    queries: rows.map((clip) => ({
      queryKey: ["promo-canvas-summary", projectId, clip.id],
      queryFn: async (): Promise<PromoCanvasSummary> => {
        const [storyboardResult, trackResult] = await Promise.all([
          api<{ storyboards: PromoCanvasSummary["storyboards"] }>(
            `/api/projects/${projectId}/storyboards?scriptEpisodeId=${clip.id}&view=summary`,
          ),
          api<{ tracks: PromoCanvasSummary["tracks"] }>(
            `/api/projects/${projectId}/tracks?scriptEpisodeId=${clip.id}&view=summary`,
          ),
        ]);
        return { storyboards: storyboardResult.storyboards, tracks: trackResult.tracks };
      },
    })),
  });

  useEffect(() => {
    // 同 legacy 形态：只在没选过片段时自动选第一个
    if (!episodeId && rows.length > 0) setEpisodeId(rows[0]?.id ?? null);
  }, [rows, episodeId]);

  const text = t as unknown as Record<string, string>;
  return (
    <div className="flex h-[calc(100vh-3rem)] min-h-0 flex-col gap-3">
      <PageToolbar title={t.canvas} bleed className="shrink-0" />
      {episodes.isLoading ? (
        <CanvasLoadingPanel onRetry={retryEpisodes} />
      ) : rows.length === 0 ? (
        <EmptyState
          spec={{
            variant: "action",
            iconKey: "action",
            titleKey: "workflowEmptyScriptTitle",
            bodyKey: "noEpisodes",
          }}
        />
      ) : (
        <div className="flex min-h-0 flex-1 gap-3">
          {/* 选择栏固定 16rem，画布吃剩余宽度并允许横向收缩（min-w-0） */}
          <aside
            data-testid="promo-clip-selector"
            className="panel w-64 shrink-0 overflow-y-auto p-2"
            aria-label={t.canvas}
          >
            <div className="mb-2 px-2 text-12 font-medium uppercase tracking-wide text-fg-subtle">
              {t.canvas}
            </div>
            <div className="space-y-1">
              {rows.map((clip, index) => {
                const summary = summaries[index]?.data;
                const state = clipCompletionState(clip, summary);
                const thumbnail = summary?.storyboards.find((row) => row.imagePath)?.imagePath;
                return (
                  <button
                    key={clip.id}
                    type="button"
                    data-testid="promo-clip-selector-item"
                    className={`flex w-full items-center gap-2 rounded-xl p-2 text-left transition-colors ${episodeId === clip.id ? "bg-accent-soft ring-1 ring-accent" : "hover:bg-hover"}`}
                    aria-pressed={episodeId === clip.id}
                    onClick={() => setEpisodeId(clip.id)}
                  >
                    <div
                      data-testid="promo-clip-thumbnail"
                      /* §7.3 F0 微缩略：48×64 的列表首帧，用登记形状 4px。 */
                      className="h-12 w-16 shrink-0 overflow-hidden rounded-keycap border border-line bg-surface"
                    >
                      {thumbnail ? (
                        <MediaPreview
                          projectId={projectId}
                          src={thumbnail}
                          kind="image"
                          ratio="16:9"
                          state="succeeded"
                          alt={interpolateMessage(t.canvasThumbnailAlt, { name: clip.name })}
                          className="h-full w-full"
                        />
                      ) : (
                        <div className="flex h-full items-center justify-center text-10 text-fg-disabled">
                          {t.canvasThumbnailPlaceholder}
                        </div>
                      )}
                    </div>
                    <span className="min-w-0 flex-1 truncate text-12 text-fg">
                      {clip.name ||
                        interpolateMessage(t.canvasClipFallbackName, { episode: clip.episode })}
                    </span>
                    <span
                      data-testid="clip-completion-badge"
                      /* §2.4 D-006 状态五态：blocked → danger，done → success，
                          其余沿用中性（processing 由 clipCompletionLabel 承担文案）。 */
                      className={`shrink-0 rounded-full px-1.5 py-0.5 text-10 ${
                        state === "blocked"
                          ? "bg-status-danger-soft text-status-danger-fg"
                          : state === "done"
                            ? "bg-status-success-soft text-status-success-fg"
                            : state === "processing"
                              ? "bg-status-running-soft text-status-running-fg"
                              : "bg-chip text-fg-muted"
                      }`}
                    >
                      {clipCompletionLabel(t, state)}
                    </span>
                  </button>
                );
              })}
            </div>
          </aside>
          {episodeId && (
            <div className="min-h-0 min-w-0 flex-1">
              {/* `promoMode` 让画布按片段语义渲染（轨道卡片走宣发布局），key 同 legacy：换片段即重建 */}
              <InfiniteCanvas
                key={episodeId}
                projectId={projectId}
                episodeId={episodeId}
                ratio={ratio}
                promoMode
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
