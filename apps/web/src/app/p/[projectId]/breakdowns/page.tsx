"use client";

/**
 * 参考片拉片列表页（D-807）：
 * 展示项目内的参考片拉片卡片列表，支持创建新拉片与进入单次拉片报告页。
 *
 * 数据通道：`useQuery` + `listReferenceBreakdowns` → `/api/projects/[projectId]/breakdowns`。
 * 卡片呈现：代表帧 F1、标题、时长、镜头数、StateChip 与台词状态 chip。
 * 轮询：若有处于 queued / running 状态的拉片，按 3000 ms 轮询更新列表。
 */

import { StateChip } from "@/components/StateChip";
import { BreakdownCreateDialog } from "@/components/breakdown/BreakdownCreateDialog";
import {
  type BreakdownSummaryItem,
  breakdownsQueryKey,
  listReferenceBreakdowns,
} from "@/lib/client/referenceBreakdowns";
import { useI18n } from "@/lib/i18n/provider";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Clock, Film, Plus } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useState } from "react";

function formatDurationSeconds(ms: number | null): string {
  if (ms == null) return "—";
  const sec = (ms / 1000).toFixed(1);
  return `${sec}s`;
}

export default function ReferenceBreakdownsPage() {
  const params = useParams<{ projectId: string }>();
  const projectId = params.projectId;
  const { t } = useI18n();
  const router = useRouter();
  const queryClient = useQueryClient();

  const [isCreateOpen, setIsCreateOpen] = useState(false);

  const breakdownsQ = useQuery({
    queryKey: breakdownsQueryKey(projectId),
    queryFn: () => listReferenceBreakdowns(projectId),
    refetchInterval: (query) => {
      const data = query.state.data ?? [];
      const hasActive = data.some(
        (b) => b.state === "queued" || b.state === "running" || b.dialogueState === "pending",
      );
      return hasActive ? 3000 : false;
    },
  });

  const breakdowns = breakdownsQ.data ?? [];

  const dialogueLabelOf = (dialogueState: string) => {
    switch (dialogueState) {
      case "no_audio":
        return t.breakdown_dialogueNoAudio;
      case "pending":
        return t.breakdown_dialoguePending;
      default:
        return t.breakdown_dialogueUnrecognized;
    }
  };

  return (
    <div className="flex h-full flex-col gap-6 p-6">
      {/* 页头 */}
      <div className="flex items-center justify-between border-b border-line pb-4">
        <div>
          <h1 className="text-20 font-semibold text-fg">{t.breakdown_pageTitle}</h1>
          <p className="mt-1 text-13 text-fg-muted">{t.breakdown_emptyHint}</p>
        </div>

        <button
          type="button"
          onClick={() => setIsCreateOpen(true)}
          className="button-primary flex items-center gap-1.5 px-4 py-2 text-13 font-medium"
        >
          <Plus className="h-4 w-4" />
          <span>{t.breakdown_new}</span>
        </button>
      </div>

      {/* 列表区 */}
      {breakdownsQ.isLoading ? (
        <div className="flex flex-1 items-center justify-center text-13 text-fg-subtle">
          {t.loading}
        </div>
      ) : breakdowns.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-line p-12 text-center bg-canvas">
          <Film className="h-10 w-10 text-fg-subtle" />
          <p className="text-15 font-semibold text-fg">{t.breakdown_emptyTitle}</p>
          <p className="max-w-md text-13 text-fg-muted">{t.breakdown_uploadHint}</p>
          <button
            type="button"
            onClick={() => setIsCreateOpen(true)}
            className="button-primary mt-2 flex items-center gap-1.5 px-4 py-2 text-13 font-medium"
          >
            <Plus className="h-4 w-4" />
            <span>{t.breakdown_new}</span>
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {breakdowns.map((item) => (
            <Link
              key={item.id}
              href={`/p/${projectId}/breakdowns/${item.id}`}
              className="group flex flex-col overflow-hidden rounded-xl border border-line bg-panel transition hover:border-accent"
            >
              {/* 封面代表帧 */}
              <div className="relative aspect-video w-full overflow-hidden bg-canvas">
                {item.coverKeyframeUrl ? (
                  <img
                    src={item.coverKeyframeUrl}
                    alt={item.title}
                    className="h-full w-full object-cover transition group-hover:scale-105"
                  />
                ) : (
                  <div className="flex h-full w-full items-center justify-center text-fg-subtle">
                    <Film className="h-8 w-8" />
                  </div>
                )}
                {/* 状态徽标浮层 */}
                <div className="absolute right-2 top-2 flex items-center gap-1.5">
                  <StateChip state={item.state} />
                </div>
              </div>

              {/* 卡片详情 */}
              <div className="flex flex-1 flex-col justify-between p-4">
                <div>
                  <h3 className="line-clamp-1 text-14 font-semibold text-fg group-hover:text-accent">
                    {item.title}
                  </h3>
                  <div className="mt-2 flex items-center gap-3 text-12 text-fg-muted">
                    <span className="flex items-center gap-1 tabular-nums">
                      <Clock className="h-3.5 w-3.5 text-fg-subtle" />
                      {formatDurationSeconds(item.durationMs)}
                    </span>
                    <span>
                      {item.shotCount} {t.breakdown_shotCount}
                    </span>
                  </div>
                </div>

                <div className="mt-3 flex items-center justify-between border-t border-line pt-2.5">
                  <span
                    className="chip bg-chip text-11 text-fg-muted"
                    title={dialogueLabelOf(item.dialogueState)}
                  >
                    {dialogueLabelOf(item.dialogueState)}
                  </span>
                  <span className="text-11 text-fg-subtle">
                    {new Date(item.createdAt).toLocaleDateString()}
                  </span>
                </div>
              </div>
            </Link>
          ))}
        </div>
      )}

      {/* 新建拉片对话框 */}
      {isCreateOpen && (
        <BreakdownCreateDialog
          projectId={projectId}
          isOpen={isCreateOpen}
          onClose={() => setIsCreateOpen(false)}
          onCreated={(created) => {
            queryClient.invalidateQueries({ queryKey: breakdownsQueryKey(projectId) });
            router.push(`/p/${projectId}/breakdowns/${created.id}`);
          }}
        />
      )}
    </div>
  );
}
