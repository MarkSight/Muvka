"use client";

import { useModalDialog } from "@/components/useModalDialog";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowUpRight, Loader2, RefreshCw, X } from "lucide-react";
import { useRouter } from "next/navigation";
import React from "react";

// Client-side DTO mirror of `resolveAssetReferences` output (apps/web/src/lib/server/assetReverseLookup.ts).
// Kept here so the panel and the asset-card badge share one shape without pulling the db package into the bundle.

export type AssetReferenceSource = "episode" | "storyboard" | "video_track";
export type AssetReferenceStatus = "active" | "cross_project" | "dangling" | "unlinked_episode";

export interface AssetReferenceItem {
  joinId: string;
  source: AssetReferenceSource;
  status: AssetReferenceStatus;
  targetId: string;
  targetKind: "asset" | "derived_asset";
  scriptEpisodeId: string | null;
  episodeNumber: number | null;
  storyboardId: string | null;
  videoTrackId: string | null;
  targetProjectId: string | null;
  order: number;
  name?: string | null;
}

export interface EpisodeReferenceGroup {
  scriptEpisodeId: string | null;
  episodeNumber: number | null;
  episodeName?: string | null;
  items: AssetReferenceItem[];
}

export type AssetReferenceResult =
  | { found: true; byEpisode: EpisodeReferenceGroup[] }
  | { found: false };

export interface AssetReferencePanelProps {
  projectId: string;
  assetId: string;
  assetKind: "asset" | "derived_asset";
  onClose: () => void;
}

/** Shared query key + fetcher so the card badge and the panel reuse one cache. */
export function useAssetReferenceResult(
  projectId: string,
  assetId: string,
  assetKind: "asset" | "derived_asset",
) {
  return useQuery({
    queryKey: ["asset-references", projectId, assetId, assetKind],
    queryFn: () =>
      api<AssetReferenceResult>(
        `/api/projects/${projectId}/asset-references?assetId=${encodeURIComponent(assetId)}&assetKind=${assetKind}`,
      ),
  });
}

export function AssetReferencePanel({
  projectId,
  assetId,
  assetKind,
  onClose,
}: AssetReferencePanelProps) {
  const { t } = useI18n();
  const router = useRouter();
  // §5.6: the panel is a modal dialog, so it reuses the shared `useModalDialog`
  // owner (native <dialog> → focus trap, Esc and focus restore) instead of a
  // hand-rolled fixed overlay. `useModalDialog(true)` is the open-state owner
  // here; the `close` event (Esc / backdrop) is bridged back to `onClose`.
  const dialogRef = useModalDialog(true, onClose);
  const query = useAssetReferenceResult(projectId, assetId, assetKind);
  const regenerate = useMutation({
    mutationFn: () =>
      api<{ taskSubmission: unknown }>(`/api/projects/${projectId}/assets/generate`, {
        method: "POST",
        // "救援" is explicitly a regenerate/repair action — always author a
        // fresh prompt before dispatch (docs/designs/2026-09-05-提示词生成
        // 与媒体生成原子化.md).
        json:
          assetKind === "derived_asset"
            ? { derivedAssetIds: [assetId], promptMode: "regenerate" }
            : { assetIds: [assetId], promptMode: "regenerate" },
      }),
  });

  function jumpToReference(item: AssetReferenceItem) {
    const focusKind =
      item.source === "storyboard"
        ? "storyboard"
        : item.source === "video_track"
          ? "videoTrack"
          : "episode";
    const focusId =
      item.source === "storyboard"
        ? item.storyboardId
        : item.source === "video_track"
          ? item.videoTrackId
          : item.scriptEpisodeId;
    const params = new URLSearchParams();
    if (item.scriptEpisodeId) params.set("scriptEpisodeId", item.scriptEpisodeId);
    if (focusId) params.set("focus", `${focusKind}:${focusId}`);
    router.push(`/p/${projectId}/production?${params.toString()}`);
    onClose();
  }

  return (
    <dialog
      ref={dialogRef}
      onCancel={onClose}
      aria-label={t.assetReferences}
      className="relative z-10 m-auto flex max-h-[85dvh] w-full flex-col gap-3 overflow-hidden rounded-xl border border-line bg-raised p-5 shadow-modal backdrop:bg-[var(--mal-overlay-modal)]"
      style={{ maxWidth: "min(640px, calc(100vw - 32px))" }}
    >
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-18 font-medium text-fg-heading">{t.assetReferences}</h2>
        <button
          type="button"
          className="btn-ghost btn-xs shrink-0"
          onClick={onClose}
          aria-label={t.close}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      <div className="min-h-0 flex-1 space-y-3 overflow-auto">
        {query.isLoading ? (
          <div className="flex items-center gap-2 py-6 text-14 text-fg-muted">
            <Loader2 size={14} className="animate-spin" />
            {t.loading}
          </div>
        ) : query.isError ? (
          <div
            role="alert"
            className="space-y-2 rounded-lg border border-status-danger-border bg-status-danger-soft p-3"
          >
            <p className="text-14 text-status-danger-fg">{t.assetRefFailed}</p>
            <button type="button" className="btn-ghost btn-xs" onClick={() => query.refetch()}>
              {t.retry}
            </button>
          </div>
        ) : query.data && !query.data.found ? (
          <p className="py-6 text-14 text-status-warning-fg">{t.assetRefNotFound}</p>
        ) : query.data && query.data.byEpisode.length === 0 ? (
          <p className="py-6 text-14 text-fg-subtle">{t.assetRefEmpty}</p>
        ) : (
          (query.data?.byEpisode ?? []).map((group) => (
            <div key={group.scriptEpisodeId ?? "__none__"} className="space-y-1.5">
              <div className="flex items-center gap-2 text-12 text-fg-muted">
                <span className="font-medium text-fg-heading">
                  {t.assetRefSourceEpisode}
                  {group.episodeNumber != null ? ` ${group.episodeNumber}` : ""}
                  {group.episodeName ? ` · ${group.episodeName}` : ""}
                </span>
              </div>
              {group.items.map((item) => (
                <ReferenceRow key={item.joinId} item={item} onJump={() => jumpToReference(item)} />
              ))}
            </div>
          ))
        )}
      </div>
      <div className="border-t border-line pt-3">
        <h3 className="mb-2 text-13 font-medium text-fg-muted">{t.rescueTitle}</h3>
        <div className="space-y-1.5">
          <button
            type="button"
            className="btn w-full"
            disabled={regenerate.isPending}
            onClick={() => regenerate.mutate()}
          >
            {regenerate.isPending ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <RefreshCw size={12} />
            )}
            {regenerate.isPending ? t.generating : t.rescueRegenerateWithReference}
          </button>
          {regenerate.isError && (
            <p className="text-12 text-status-danger-fg">{t.assetRefFailed}</p>
          )}
          {[t.rescueInpaint, t.rescueFaceSwap, t.rescueUpscale].map((label) => (
            <div
              key={label}
              className="flex items-center justify-between rounded-lg border border-line bg-panel px-2 py-1.5 text-12 text-fg-subtle"
            >
              <span>{label}</span>
              <span className="text-fg-disabled">{t.rescueNotProvided}</span>
            </div>
          ))}
        </div>
      </div>
    </dialog>
  );
}

function ReferenceRow({
  item,
  onJump,
}: {
  item: AssetReferenceItem;
  onJump: () => void;
}) {
  const { t } = useI18n();
  const sourceLabel = sourceLabels(item.source, t);
  const statusLabel = statusLabels(item.status, t);
  const displayName =
    item.name ??
    (item.source === "episode"
      ? item.episodeNumber != null
        ? `${t.assetRefSourceEpisode} ${item.episodeNumber}`
        : t.assetRefSourceEpisode
      : item.source === "storyboard"
        ? item.order != null
          ? `镜 ${item.order}`
          : t.assetRefSourceStoryboard
        : item.order != null
          ? `轨道 ${item.order}`
          : t.assetRefSourceTrack);

  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-panel p-2 text-12">
      <span className="chip bg-chip text-fg-muted">{sourceLabel}</span>
      <span className={`chip ${statusChips[item.status]}`}>{statusLabel}</span>
      <span className="min-w-0 flex-1 truncate font-medium text-fg" title={displayName}>
        {displayName}
      </span>
      {item.status === "active" || item.status === "unlinked_episode" ? (
        <button type="button" className="btn-ghost btn-xs" onClick={onJump}>
          <ArrowUpRight size={12} />
          {item.status === "active" ? t.assetRefJumpToProduction : t.assetRefJumpToOrphan}
        </button>
      ) : item.status === "cross_project" && item.targetProjectId ? (
        <span className="text-11 text-status-warning-fg">
          {t.assetRefCrossProjectHint.replace("{project}", item.targetProjectId)}
        </span>
      ) : null}
    </div>
  );
}

function sourceLabels(source: AssetReferenceSource, t: ReturnType<typeof useI18n>["t"]): string {
  if (source === "episode") return t.assetRefSourceEpisode;
  if (source === "storyboard") return t.assetRefSourceStoryboard;
  return t.assetRefSourceTrack;
}

function statusLabels(status: AssetReferenceStatus, t: ReturnType<typeof useI18n>["t"]): string {
  if (status === "active") return t.assetRefStatusActive;
  if (status === "cross_project") return t.assetRefStatusCrossProject;
  if (status === "dangling") return t.assetRefStatusDangling;
  return t.assetRefStatusUnlinked;
}

/**
 * §2.4 五态语义色（主题不可覆盖）：chip 本体保持中性，只有语义用 -soft 底 + -fg 字。
 * `active`（引用有效）→ success；`cross_project`（跨项目提示）→ warning；
 * `dangling`（断链）→ danger；`unlinked_episode`（游离集）→ awaiting（待确认）。
 */
const statusChips: Record<AssetReferenceStatus, string> = {
  active: "bg-status-success-soft text-status-success-fg",
  cross_project: "bg-status-warning-soft text-status-warning-fg",
  dangling: "bg-status-danger-soft text-status-danger-fg",
  unlinked_episode: "bg-status-awaiting-soft text-status-awaiting-fg",
};
