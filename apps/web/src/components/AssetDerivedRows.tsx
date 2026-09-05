"use client";

import type { CSSProperties, ReactNode } from "react";
import { useI18n } from "../lib/i18n/provider";
import { type MediaCandidate, MediaCandidateStrip } from "./MediaCandidateStrip";
import { MediaPreview } from "./MediaPreview";
import {
  type DerivedAssetPreviewItem,
  type DerivedAssetRow,
  derivedAssetPreviewItem,
  derivedAssetPromptText,
  derivedCandidatePreviewItem,
} from "./assetDerivedRowsModel";

export type { DerivedAssetPreviewItem, DerivedAssetRow } from "./assetDerivedRowsModel";

export type ThreeViewDerivationAsset = {
  type: string;
  sheetKind: string | null;
  referenceImagePath: string | null;
  generatedImagePath?: string | null;
};

/** Dictionary keys resolved by the caller; keeps this helper locale-free. */
export function threeViewDerivationEntry(
  asset: ThreeViewDerivationAsset,
  hasDerivedPoses = false,
): "threeViewRederive" | "threeViewDerivePoses" | null {
  if (asset.type !== "character" || asset.sheetKind !== "three_view" || !asset.referenceImagePath) {
    return null;
  }
  return hasDerivedPoses ? "threeViewRederive" : "threeViewDerivePoses";
}

export type DerivedTemplateKind = "pose" | "expression_grid" | "costume_prop_sheet";

export interface DerivedTemplateState {
  kind: DerivedTemplateKind;
  disabled: boolean;
  reasonKey: string | null;
}

/** Per-template enablement for the "generate derived asset" button group
 *  (D-015 L5): pose needs a three-view character sheet with a reference image;
 *  the two sheet templates need any reference or generated image. Disabled
 *  templates carry a reasonKey so the UI can explain why instead of failing
 *  after the click. */
export function derivationTemplateStates(asset: ThreeViewDerivationAsset): DerivedTemplateState[] {
  const hasReferenceImage = Boolean(asset.referenceImagePath ?? asset.generatedImagePath);
  const isThreeViewSheet = asset.type === "character" && asset.sheetKind === "three_view";
  return [
    {
      kind: "pose",
      disabled: !asset.referenceImagePath || !isThreeViewSheet,
      reasonKey: !asset.referenceImagePath
        ? "deriveNeedsReference"
        : !isThreeViewSheet
          ? "deriveNeedsThreeViewSheet"
          : null,
    },
    {
      kind: "expression_grid",
      disabled: !hasReferenceImage,
      reasonKey: hasReferenceImage ? null : "deriveNeedsReference",
    },
    {
      kind: "costume_prop_sheet",
      disabled: !hasReferenceImage,
      reasonKey: hasReferenceImage ? null : "deriveNeedsReference",
    },
  ];
}

export function threeViewReferenceHint(input: {
  sheetKind: string | null;
  poseCount: number;
}): "derived_pose_reference" | "three_view_sheet_reference_warning" | null {
  if (input.sheetKind !== "three_view") return null;
  return input.poseCount > 0 ? "derived_pose_reference" : "three_view_sheet_reference_warning";
}

function assetPreviewFrameStyle(width = "8rem"): CSSProperties {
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
  baseAsset,
  onDeriveTemplate,
  derivePendingKind,
}: {
  projectId: string;
  derived: DerivedAssetRow[];
  candidatesById: Map<string, MediaCandidate[]>;
  ratio: string;
  onSelectCandidate: (candidateId: string) => void;
  onOpenPreview: (preview: DerivedAssetPreviewItem) => void;
  renderActions?: (derived: DerivedAssetRow) => ReactNode;
  baseAsset?: ThreeViewDerivationAsset;
  onDeriveTemplate?: (kind: DerivedTemplateKind) => void;
  derivePendingKind?: string | null;
}) {
  const { t } = useI18n();
  const poseCount = derived.filter((row) => row.kind === "pose").length;
  const derivationLabel = baseAsset ? threeViewDerivationEntry(baseAsset, poseCount > 0) : null;
  const templateStates = baseAsset && onDeriveTemplate ? derivationTemplateStates(baseAsset) : null;
  if (derived.length === 0 && !derivationLabel && !templateStates) return null;

  const templateLabel: Record<DerivedTemplateKind, string> = {
    pose: t.deriveThreeView,
    expression_grid: t.deriveExpressionGrid,
    costume_prop_sheet: t.deriveCostumePropSheet,
  };

  return (
    <div className="border-t border-edge pt-2">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <span className="text-[11px] uppercase tracking-wide text-zinc-500">{t.derived}</span>
        <span className="text-[11px] text-zinc-600">{derived.length}</span>
        {templateStates && (
          <div className="ml-auto flex flex-wrap items-center gap-1">
            {templateStates.map((entry) => {
              const reason = entry.reasonKey
                ? (t as Record<string, string>)[entry.reasonKey]
                : undefined;
              return (
                <button
                  key={entry.kind}
                  type="button"
                  className="btn-ghost px-2 py-1 text-[11px]"
                  disabled={entry.disabled || derivePendingKind != null}
                  title={reason}
                  onClick={() => onDeriveTemplate?.(entry.kind)}
                >
                  {templateLabel[entry.kind]}
                </button>
              );
            })}
          </div>
        )}
      </div>
      {baseAsset &&
        threeViewReferenceHint({ sheetKind: baseAsset.sheetKind, poseCount }) ===
          "three_view_sheet_reference_warning" && (
          <p className="mb-2 text-[11px] text-amber-300">{t.threeViewVideoReferenceWarning}</p>
        )}
      <div className="space-y-2">
        {derived.map((d) => {
          const candidates = candidatesById.get(`derived_asset:${d.id}:image`) ?? [];
          const actions = renderActions?.(d);
          return (
            <div
              key={d.id}
              className="asset-derived-card rounded-md border border-edge bg-zinc-950/20 p-2 text-xs text-zinc-300"
            >
              <div className="flex min-w-0 items-start gap-2">
                <div
                  className="asset-derived-preview-frame shrink-0 overflow-hidden rounded-md border border-edge"
                  style={assetPreviewFrameStyle()}
                >
                  <MediaPreview
                    projectId={projectId}
                    src={d.generatedImagePath}
                    kind="image"
                    ratio={ratio}
                    state={d.generationState}
                    alt={d.name}
                    className="w-full rounded-none border-0"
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
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="chip shrink-0 bg-zinc-800 text-zinc-400">{d.kind}</span>
                    <span className="truncate font-medium text-zinc-200">{d.name}</span>
                    <span className="ml-auto shrink-0">
                      <StateChip state={d.generationState} />
                    </span>
                  </div>
                  {derivedAssetPromptText(d) && (
                    <p className="line-clamp-2 whitespace-pre-wrap font-mono text-[11px] leading-4 text-zinc-500">
                      {derivedAssetPromptText(d)}
                    </p>
                  )}
                  {actions && <div className="pt-0.5">{actions}</div>}
                </div>
              </div>
              {candidates.length > 0 && (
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
                  size="sm"
                />
              )}
            </div>
          );
        })}
      </div>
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
