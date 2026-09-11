"use client";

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
    <div className="fixed inset-0 z-50 flex items-center justify-center p-6">
      <button
        type="button"
        className="absolute inset-0 h-full w-full bg-black/70"
        onClick={onClose}
        aria-label={t.close}
      />
      <div className="panel relative z-10 flex max-h-[85vh] w-full max-w-2xl flex-col gap-3 p-4">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-white">{t.assetReferences}</h2>
          <button
            type="button"
            className="text-zinc-400 hover:text-white"
            onClick={onClose}
            aria-label={t.close}
          >
            <X size={16} />
          </button>
        </div>
        <div className="min-h-0 flex-1 space-y-3 overflow-auto">
          {query.isLoading ? (
            <div className="flex items-center gap-2 py-6 text-sm text-zinc-400">
              <Loader2 size={14} className="animate-spin" />
              {t.loading}
            </div>
          ) : query.isError ? (
            <div className="space-y-2 rounded-md border border-red-500/40 bg-red-950/30 p-3">
              <p className="text-sm text-red-200">{t.assetRefFailed}</p>
              <button type="button" className="btn-ghost text-xs" onClick={() => query.refetch()}>
                {t.retry}
              </button>
            </div>
          ) : query.data && !query.data.found ? (
            <p className="py-6 text-sm text-amber-300">{t.assetRefNotFound}</p>
          ) : query.data && query.data.byEpisode.length === 0 ? (
            <p className="py-6 text-sm text-zinc-500">{t.assetRefEmpty}</p>
          ) : (
            (query.data?.byEpisode ?? []).map((group) => (
              <div key={group.scriptEpisodeId ?? "__none__"} className="space-y-1.5">
                <div className="flex items-center gap-2 text-xs text-zinc-400">
                  <span className="font-medium text-white">
                    {t.assetRefSourceEpisode}
                    {group.episodeNumber != null ? ` ${group.episodeNumber}` : ""}
                    {group.episodeName ? ` · ${group.episodeName}` : ""}
                  </span>
                </div>
                {group.items.map((item) => (
                  <ReferenceRow
                    key={item.joinId}
                    item={item}
                    onJump={() => jumpToReference(item)}
                  />
                ))}
              </div>
            ))
          )}
        </div>
        <div className="border-t border-edge pt-3">
          <h3 className="mb-2 text-xs font-semibold text-white">{t.rescueTitle}</h3>
          <div className="space-y-1.5">
            <button
              type="button"
              className="btn flex w-full items-center justify-center gap-1.5 text-xs"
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
            {regenerate.isError && <p className="text-xs text-red-300">{t.assetRefFailed}</p>}
            {[t.rescueInpaint, t.rescueFaceSwap, t.rescueUpscale].map((label) => (
              <div
                key={label}
                className="flex items-center justify-between rounded-md border border-edge bg-zinc-950/20 px-2 py-1.5 text-xs text-zinc-500"
              >
                <span>{label}</span>
                <span className="text-zinc-600">{t.rescueNotProvided}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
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
    <div className="flex flex-wrap items-center gap-2 rounded-md border border-edge bg-zinc-950/20 p-2 text-xs">
      <span className="chip bg-zinc-800 text-zinc-400">{sourceLabel}</span>
      <span className={`chip ${statusChips[item.status]}`}>{statusLabel}</span>
      <span className="min-w-0 flex-1 truncate font-medium text-zinc-300" title={displayName}>
        {displayName}
      </span>
      {item.status === "active" || item.status === "unlinked_episode" ? (
        <button type="button" className="btn-ghost px-2 py-1 text-[11px]" onClick={onJump}>
          <ArrowUpRight size={12} />
          {item.status === "active" ? t.assetRefJumpToProduction : t.assetRefJumpToOrphan}
        </button>
      ) : item.status === "cross_project" && item.targetProjectId ? (
        <span className="text-[10px] text-amber-300">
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

const statusChips: Record<AssetReferenceStatus, string> = {
  active: "bg-emerald-900 text-emerald-300",
  cross_project: "bg-amber-900 text-amber-300",
  dangling: "bg-red-900 text-red-300",
  unlinked_episode: "bg-orange-900 text-orange-300",
};
