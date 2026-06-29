"use client";

import type { CSSProperties, ReactNode } from "react";
import { useI18n } from "../lib/i18n/provider";
import { type MediaCandidate, MediaCandidateStrip } from "./MediaCandidateStrip";
import { MediaPreview } from "./MediaPreview";
import {
  type DerivedAssetPreviewItem,
  type DerivedAssetRow,
  derivedAssetPreviewItem,
  derivedCandidatePreviewItem,
} from "./assetDerivedRowsModel";

export type { DerivedAssetPreviewItem, DerivedAssetRow } from "./assetDerivedRowsModel";

function assetPreviewFrameStyle(width = "13.333rem"): CSSProperties {
  return { width };
}

export function AssetDerivedRows({
  projectId,
  derived,
  candidatesById,
  ratio,
  onSelectCandidate,
  onOpenPreview,
  renderActions,
}: {
  projectId: string;
  derived: DerivedAssetRow[];
  candidatesById: Map<string, MediaCandidate[]>;
  ratio: string;
  onSelectCandidate: (candidateId: string) => void;
  onOpenPreview: (preview: DerivedAssetPreviewItem) => void;
  renderActions?: (derived: DerivedAssetRow) => ReactNode;
}) {
  const { t } = useI18n();
  if (derived.length === 0) return null;

  return (
    <div className="border-t border-edge pt-2">
      <p className="mb-1 text-[11px] uppercase tracking-wide text-zinc-500">{t.derived}</p>
      {derived.map((d) => {
        const candidates = candidatesById.get(`derived_asset:${d.id}:image`) ?? [];
        return (
          <div key={d.id} className="flex flex-wrap items-center gap-2 py-1 text-xs text-zinc-300">
            <div
              className="asset-derived-preview-frame h-8 max-w-[45%] shrink-0"
              style={assetPreviewFrameStyle("8rem")}
            >
              <MediaPreview
                projectId={projectId}
                src={d.generatedImagePath}
                kind="image"
                ratio={ratio}
                state={d.generationState}
                alt={d.name}
                className="h-full w-full"
                onClick={
                  d.generatedImagePath
                    ? () => {
                        const item = derivedAssetPreviewItem(d, ratio);
                        if (item) onOpenPreview(item);
                      }
                    : undefined
                }
              />
            </div>
            <span className="chip bg-zinc-800 text-zinc-400">{d.kind}</span>
            <span className="truncate">{d.name}</span>
            <span className="ml-auto">
              <StateChip state={d.generationState} />
            </span>
            {renderActions?.(d)}
            {candidates.length > 0 && (
              <div className="basis-full pl-12">
                <MediaCandidateStrip
                  projectId={projectId}
                  candidates={candidates}
                  kind="image"
                  ratio={ratio}
                  onSelect={onSelectCandidate}
                  onPreview={(candidate) => {
                    const item = derivedCandidatePreviewItem(candidate, d, ratio);
                    if (item) onOpenPreview(item);
                  }}
                />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function StateChip({ state }: { state: string }) {
  const { t } = useI18n();
  const colors: Record<string, string> = {
    idle: "bg-zinc-700 text-zinc-300",
    queued: "bg-amber-900 text-amber-300",
    generating: "bg-blue-900 text-blue-300",
    succeeded: "bg-emerald-900 text-emerald-300",
    failed: "bg-red-900 text-red-300",
    cancelled: "bg-zinc-800 text-zinc-500",
    remote_pending: "bg-cyan-950 text-cyan-300",
    abandoned_pending: "bg-violet-950 text-violet-300",
    expired: "bg-zinc-800 text-zinc-400",
    ignored: "bg-zinc-800 text-zinc-400",
  };
  const label = (t as Record<string, string>)[`state_${state}`] ?? state;
  return <span className={`chip ${colors[state] ?? colors.idle}`}>{label}</span>;
}
