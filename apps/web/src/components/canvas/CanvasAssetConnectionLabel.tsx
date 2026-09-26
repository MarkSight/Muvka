/**
 * 画布连线标签：把资产的类别（角色/场景/道具…）和资产名拼成一条可点击的 @提及。
 *
 * 数据通道：资产名、类别、id 都由调用方 `InfiniteCanvas.tsx` 从画布节点数据传入；本文件不发请求。
 * 边界：只负责文案与呈现；形状断言由 `AssetMentionText` 负责，点击后的跳转在别处。
 * 状态：没有 loading/error；`assetType` 缺失时类别为空串，标签只显示名字。
 * 响应式：不分档，跟随父级文本样式换行。
 * 动画：无。
 */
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

/**
 * 把资产类型映射成本地化类别名。
 *
 * 兼容旧别名：`role` 按角色、`tool` 按道具处理。未识别的类型（含 undefined）返回空串，
 * 让调用方渲染纯名字，而不是硬塞一个兜底类别。
 */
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

/**
 * 不读 i18n 的纯展示版本：调用方把已翻译好的 `category` 传进来。
 *
 * 存在的意义是让标签可以在没有 I18nProvider 的地方（服务端渲染、测试）直接渲染。
 * `catalog` 只挂这一条资产，`AssetMentionText` 因此不必再查项目资产表。
 */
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
  /** 已翻译的类别名；空串表示不显示类别前缀。 */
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

/**
 * 读 i18n 的包装版本：按 `assetType` 取类别名，再交给 `CanvasAssetConnectionLabelView`。
 */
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
