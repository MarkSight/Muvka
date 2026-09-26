import type { AssetMentionCatalogItem } from "@markartland/shared/assetMentions";
import { resolveAssetLabel } from "@markartland/shared/assetMentions";
import React from "react";
import type { Dict } from "../lib/i18n/dictionaries";
import { AssetMentionText } from "./AssetMentionText";

export type TrackReferenceMention = {
  videoTrackId: string;
  sourceKind: string;
  sourceId: string;
  role: string;
  order: number;
  referenceWarning?: "three_view_fallback";
};

type TrackReferenceDisplay = { kind: "mention"; text: string } | { kind: "plain"; label: string };

export function trackReferenceDisplay(
  ref: TrackReferenceMention,
  catalog: AssetMentionCatalogItem[],
  t: Dict,
): TrackReferenceDisplay | null {
  if (ref.sourceKind === "asset" || ref.sourceKind === "derived_asset") {
    const item = resolveAssetLabel(ref.sourceId, ref.sourceKind, catalog);
    return item ? { kind: "mention", text: `@[asset:${ref.sourceId}]` } : null;
  }
  if (ref.sourceKind === "storyboard_image") {
    if (ref.role === "first_frame") return { kind: "plain", label: t.refFirstFrame };
    if (ref.role === "last_frame") return { kind: "plain", label: t.refLastFrame };
    return { kind: "plain", label: t.refStoryboardImage };
  }
  if (ref.sourceKind === "audio") {
    const item = resolveAssetLabel(ref.sourceId, "asset", catalog);
    return item
      ? { kind: "mention", text: `@[asset:${ref.sourceId}]` }
      : { kind: "plain", label: t.audio };
  }
  return null;
}

export function referenceRoleLabel(role: string, t: Dict): string {
  switch (role) {
    case "first_frame":
      return t.refFirstFrame;
    case "last_frame":
      return t.refLastFrame;
    case "voice":
      return t.refVoice;
    case "bgm":
      return t.refBgm;
    case "audio":
      return t.audio;
    default:
      return t.reference;
  }
}

export function TrackReferenceMentionChips({
  refs,
  catalog,
  t,
}: {
  refs: TrackReferenceMention[];
  catalog: AssetMentionCatalogItem[];
  t: Dict;
}) {
  if (refs.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1.5">
      {refs.map((ref) => {
        const display = trackReferenceDisplay(ref, catalog, t);
        if (!display) return null;
        const role = referenceRoleLabel(ref.role, t);
        const title = display.kind === "mention" ? undefined : `${role} ${display.label}`;
        const warning =
          ref.referenceWarning === "three_view_fallback" ? t.threeViewMentionWarning : null;
        return (
          <span
            key={`${ref.sourceKind}:${ref.sourceId}:${ref.role}:${ref.order}`}
            className="chip rounded-keycap bg-zinc-800/80 text-zinc-400"
            title={title}
          >
            {role}{" "}
            {display.kind === "mention" ? (
              <AssetMentionText text={display.text} catalog={catalog} />
            ) : (
              display.label
            )}
            {warning && <span className="ml-1 text-status-warning-fg">{warning}</span>}
          </span>
        );
      })}
    </div>
  );
}
