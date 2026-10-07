"use client";

/**
 * 回填选择器：从别的轨道已成功的候选里挑一个挂到当前轨，不重新计算、不调用 provider。
 *
 * 数据通道：候选列表由父级查询后经 props 传入，本组件不发请求；点选后把候选 id 交给 `onPick`，
 * 实际回填请求由父级的 mutation 发起。候选行只有 trackId / createdAt，没有轨序号：序号优先取
 * `trackOrders` prop，缺省时只读 React Query 里同集的 `["episode-tracks", …]` 缓存（制作页本来就在用），
 * 都取不到才显示「其他镜头」。候选序号 K = 该轨全部候选（含失败）按创建时间的 1 起序号，与生成顺序一致。
 * 边界与提交语义：点选即提交，没有二次确认、没有取消入口，也不管理焦点（不使用对话框）——需要确认
 * 或撤销的场景由调用方负责。不负责候选的加载、排序与配额。
 * 状态集合：没有可用候选时显示空态文案；没有 loading / error 分支（查询态归父级）。
 * 列表形态：按来源镜头分组，长列表默认折叠，展开才挂载缩略图（上百个视频同时挂载会拖垮页面）；
 * 总数不超过 6 条时默认展开；展开区限高滚动。候选 id 只进 `data-candidate-id`，不作为可见文字。
 * 行高：`btn-xs` 固定 1.5rem，装不下 40px 缩略图（会溢出压住下一组标题），候选行用 `!h-auto min-h-12`
 * 随内容撑高；滚动区底部留 `pb-3`，滚到底最后一行不被裁。
 * 响应式：按钮整行铺满，窄屏可点区域不变。动画：无。
 */

import { useI18n } from "@/lib/i18n/provider";
import { type QueryClient, QueryClientContext } from "@tanstack/react-query";
import { useParams } from "next/navigation";
import React, { useContext, useMemo, useState } from "react";
import { MediaPreview } from "./MediaPreview";

/** 候选的最小字段集；`filePath` 为空表示还没产出可用的成品。 */
export interface BackfillCandidate {
  id: string;
  /** 所属轨道；与当前轨道相同的不参与回填。 */
  trackId: string;
  /** 任务状态枚举，只有 `succeeded` 可回填。 */
  state: string;
  /** `null` 表示没有产出文件（生成中或失败），不可回填。 */
  filePath: string | null;
  /** 该候选派生自哪个候选的谱系记录（见 generations/derive）；等于自身 id 属自引用，排除。 */
  sourceCandidateId?: string | null;
  /** 创建时间戳（ms），用来给同一轨内的候选排序号。 */
  createdAt?: number;
}

/** 缩略图比例只是画框占位，列表里统一用方形视口。 */
const THUMB_RATIO = "1:1";

/** 可采用候选不超过这个数时默认全部展开。 */
const AUTO_EXPAND_MAX = 6;

/** 从同集 `episode-tracks` 查询缓存里收集 trackId → 集内顺序（0 基）；没有缓存返回空表。 */
function trackOrdersFromCache(client: QueryClient | null | undefined) {
  const orders: Record<string, number> = {};
  if (!client) return orders;
  for (const [, value] of client.getQueriesData<{ tracks?: { id: string; order: number }[] }>({
    queryKey: ["episode-tracks"],
  })) {
    for (const track of value?.tracks ?? []) orders[track.id] = track.order;
  }
  return orders;
}

interface BackfillEntry {
  candidate: BackfillCandidate;
  /** 该轨内的 1 起候选序号。 */
  ordinal: number;
}

interface BackfillGroup {
  trackId: string;
  /** 来源轨的集内顺序（0 基）；`null` = 取不到。 */
  order: number | null;
  entries: BackfillEntry[];
}

/**
 * 可选候选列表：只列「别的轨道 + 已成功 + 有文件 + 来源不是自身的」候选。
 *
 * 四条过滤都为了防止回填出一个不可用或自引用的结果；被过滤掉的候选不解释原因，也不占位
 * （但失败候选仍占候选序号，保证「候选 K」与来源镜头里看到的一致）。
 */
export function CandidateBackfillPicker({
  candidates,
  currentTrackId,
  onPick,
  trackOrders,
  projectId,
  defaultExpanded = false,
}: {
  candidates: BackfillCandidate[];
  currentTrackId: string;
  onPick: (candidateId: string) => void;
  /** trackId → 集内顺序（0 基）；省略时读查询缓存。 */
  trackOrders?: Record<string, number>;
  /** 缩略图所属项目；省略时取路由里的 `projectId`，都没有则不画缩略图。 */
  projectId?: string;
  /** 强制初始展开所有分组；省略时按候选总数决定。 */
  defaultExpanded?: boolean;
}) {
  const { t } = useI18n();
  const queryClient = useContext(QueryClientContext);
  const params = useParams<{ projectId?: string }>();
  const thumbProjectId = projectId ?? params?.projectId;
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const orders = trackOrders ?? trackOrdersFromCache(queryClient);

  const groups = useMemo(() => {
    const ordinalById = new Map<string, number>();
    const byTrack = new Map<string, BackfillCandidate[]>();
    for (const candidate of candidates) {
      byTrack.set(candidate.trackId, [...(byTrack.get(candidate.trackId) ?? []), candidate]);
    }
    const otherTrackIds = new Set(
      candidates.filter((candidate) => candidate.trackId !== currentTrackId).map((c) => c.trackId),
    );
    for (const list of byTrack.values()) {
      [...list]
        .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
        .forEach((candidate, index) => ordinalById.set(candidate.id, index + 1));
    }
    const result: BackfillGroup[] = [];
    for (const [trackId, list] of byTrack) {
      if (!otherTrackIds.has(trackId)) continue;
      const entries = list
        .filter(
          (candidate) =>
            candidate.state === "succeeded" &&
            !!candidate.filePath &&
            candidate.sourceCandidateId !== candidate.id,
        )
        .map((candidate) => ({ candidate, ordinal: ordinalById.get(candidate.id) ?? 1 }))
        .sort((a, b) => a.ordinal - b.ordinal);
      if (entries.length > 0) result.push({ trackId, order: orders[trackId] ?? null, entries });
    }
    // 取不到序号的组排在最后，其余按集内顺序。
    return result.sort(
      (a, b) =>
        (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER) ||
        a.trackId.localeCompare(b.trackId),
    );
  }, [candidates, currentTrackId, orders]);
  const total = groups.reduce((sum, group) => sum + group.entries.length, 0);
  // 候选少时直接展开；上百条的长列表才默认折叠。
  const autoExpand = defaultExpanded || total <= AUTO_EXPAND_MAX;

  return (
    <section className="space-y-2" data-testid="candidate-backfill-picker">
      <h3 className="text-12 font-medium text-fg-muted">{t.backfillCandidate}</h3>
      <p className="text-12 text-fg-subtle">{t.backfillNoCompute}</p>
      {total === 0 ? (
        <p className="text-12 text-fg-subtle">{t.empty}</p>
      ) : (
        <>
          <p className="text-12 text-fg-subtle">
            {t.backfillTotalCount.replace("{count}", String(total))}
          </p>
          <div
            className="max-h-64 space-y-1 overflow-y-auto pb-3"
            data-testid="candidate-backfill-list"
          >
            {groups.map((group) => {
              const open = expanded[group.trackId] ?? autoExpand;
              const groupLabel = (
                group.order === null ? t.backfillUnknownShotGroup : t.backfillShotGroup
              )
                .replace("{n}", String((group.order ?? 0) + 1))
                .replace("{count}", String(group.entries.length));
              return (
                <div key={group.trackId} data-track-id={group.trackId}>
                  <button
                    type="button"
                    className="btn-ghost btn-xs block w-full text-left"
                    aria-expanded={open}
                    onClick={() =>
                      setExpanded((current) => ({ ...current, [group.trackId]: !open }))
                    }
                  >
                    {groupLabel}
                  </button>
                  {open && (
                    <div className="space-y-1 pl-2">
                      {group.entries.map(({ candidate, ordinal }) => (
                        <button
                          type="button"
                          key={candidate.id}
                          data-candidate-id={candidate.id}
                          className="btn-ghost btn-xs !h-auto min-h-12 flex w-full items-center gap-2 py-1 text-left"
                          onClick={() => onPick(candidate.id)}
                        >
                          {thumbProjectId && (
                            <span className="block h-10 w-10 shrink-0 overflow-hidden">
                              <MediaPreview
                                projectId={thumbProjectId}
                                src={candidate.filePath}
                                kind="video"
                                ratio={THUMB_RATIO}
                                state={candidate.state}
                                viewport="square"
                                fit="cover"
                                frame="micro"
                              />
                            </span>
                          )}
                          <span className="min-w-0 flex-1 truncate">
                            {(group.order === null
                              ? t.backfillUnknownShotCandidate
                              : t.backfillShotCandidate
                            )
                              .replace("{n}", String((group.order ?? 0) + 1))
                              .replace("{k}", String(ordinal))}
                          </span>
                          <span className="shrink-0 text-fg-subtle">
                            {t[`state_${candidate.state}` as keyof typeof t] ?? candidate.state}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}
