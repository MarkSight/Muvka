"use client";

/**
 * 资产卡预览画框的唯一宽度 owner：把请求比例（或媒体实测比例）换算成 rail 宽度。
 *
 * 数据通道：assets 页、production 页的资产卡传入 `projectId`/`src`/`ratio` → 本组件 →
 * `MediaPreview`。宽度公式在 `mediaPreviewLayout.assetPreviewRailStyle`，本组件不发请求。
 * 边界：媒体加载、失败占位与播放归 `MediaPreview`；本组件只管画框宽度与比例回退。
 * 状态集合：无自有 loading / empty / error；`state` 原样透传，由 `MediaPreview` 决定占位文案。
 * 响应式：宽度用 `rem` 计算（`min(42%, 比例 × 18rem)`），竖版媒体不会把卡片撑高过 18rem。
 * 动画：无。
 */

import { useEffect, useState } from "react";
import { type MediaKind, MediaPreview } from "./MediaPreview";
import { assetPreviewRailStyle } from "./mediaPreviewLayout";

/**
 * 按真实像素比重排的资产卡预览画框。
 *
 * `ratio` 只是元数据到达前的回退比例；`MediaPreview` 报回实测像素比后改用实测值，卡片按真实
 * 比例重排（同一 `src` 只报一次）。`src` 变化时清空实测比例，否则上一张素材的比例会套到新素材上。
 */
export function AdaptiveMediaRail({
  projectId,
  src,
  kind,
  ratio,
  state,
  alt,
  onClick,
  ratioLabel,
}: {
  projectId: string;
  src: string | null | undefined;
  kind: Exclude<MediaKind, "audio">;
  ratio: string;
  state?: string;
  alt?: string;
  onClick?: () => void;
  /** 角标文案；省略时角标显示实测比例（如 `1280:720`）。设定图传「设定图 16:9」这类固定说法。 */
  ratioLabel?: string;
}) {
  const [actualRatio, setActualRatio] = useState<string | null>(null);
  // src 换了就得重新等元数据，清掉上一张的比例；与任何表单值无关，依赖只放 src。
  // biome-ignore lint/correctness/useExhaustiveDependencies: source changes reset the intrinsic ratio
  useEffect(() => setActualRatio(null), [src]);
  const displayRatio = actualRatio ?? ratio;

  return (
    <div
      className="asset-preview-rail shrink-0 self-start overflow-hidden rounded-lg"
      style={assetPreviewRailStyle(displayRatio)}
    >
      <MediaPreview
        projectId={projectId}
        src={src}
        kind={kind}
        ratio={displayRatio}
        state={state}
        alt={alt}
        ratioLabel={ratioLabel}
        // §7.3 F2：资产卡的画框嵌在一层 `container` 卡片里，用登记的内侧 8px 圆角（即默认值）。
        frame="card"
        className="h-auto w-full"
        onClick={onClick}
        onNaturalSize={(width, height) => setActualRatio(`${width}:${height}`)}
      />
    </div>
  );
}
