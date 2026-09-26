"use client";

import { useEffect, useState } from "react";
import { type MediaKind, MediaPreview } from "./MediaPreview";
import { assetPreviewRailStyle } from "./mediaPreviewLayout";

/** One width owner for asset cards; actual pixels override the requested canvas after load. */
export function AdaptiveMediaRail({
  projectId,
  src,
  kind,
  ratio,
  state,
  alt,
  onClick,
}: {
  projectId: string;
  src: string | null | undefined;
  kind: Exclude<MediaKind, "audio">;
  ratio: string;
  state?: string;
  alt?: string;
  onClick?: () => void;
}) {
  const [actualRatio, setActualRatio] = useState<string | null>(null);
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
        // §7.3 F2: the asset card's frame lives inside a `container` card, so
        // it carries the registered inner 8px radius (the default).
        frame="card"
        className="h-auto w-full"
        onClick={onClick}
        onNaturalSize={(width, height) => setActualRatio(`${width}:${height}`)}
      />
    </div>
  );
}
