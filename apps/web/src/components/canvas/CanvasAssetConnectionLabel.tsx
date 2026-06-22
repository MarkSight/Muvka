import type { AssetKind } from "@markartland/shared/assetMentions";
import React from "react";
import type { Dict } from "../../lib/i18n/dictionaries";
import { useI18n } from "../../lib/i18n/provider";
import { AssetMentionText } from "../AssetMentionText";

type AssetCategoryDictionary = Pick<
  Dict,
  | "assetCategoryCharacter"
  | "assetCategoryScene"
  | "assetCategoryProp"
  | "assetCategoryClip"
  | "assetCategoryAudio"
>;

export function canvasAssetCategoryLabel(type: string | undefined, t: AssetCategoryDictionary) {
  switch (type) {
    case "character":
    case "role":
      return t.assetCategoryCharacter;
    case "scene":
      return t.assetCategoryScene;
    case "prop":
    case "tool":
      return t.assetCategoryProp;
    case "clip":
      return t.assetCategoryClip;
    case "audio":
      return t.assetCategoryAudio;
    default:
      return "";
  }
}

export function CanvasAssetConnectionLabelView({
  assetId,
  assetKind,
  name,
  category,
  className,
}: {
  assetId: string;
  assetKind: AssetKind;
  name: string;
  category: string;
  className?: string;
}) {
  const prefix = category ? `${category} ` : "";
  return (
    <AssetMentionText
      text={`${prefix}@[asset:${assetId}]`}
      catalog={[{ assetId, assetKind, name, type: "" }]}
      className={className}
    />
  );
}

export function CanvasAssetConnectionLabel({
  assetId,
  assetKind,
  name,
  assetType,
  className,
}: {
  assetId: string;
  assetKind: AssetKind;
  name: string;
  assetType?: string;
  className?: string;
}) {
  const { t } = useI18n();
  return (
    <CanvasAssetConnectionLabelView
      assetId={assetId}
      assetKind={assetKind}
      name={name}
      category={canvasAssetCategoryLabel(assetType, t)}
      className={className}
    />
  );
}
