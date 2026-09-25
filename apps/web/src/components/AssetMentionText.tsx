import type { AssetMentionCatalogItem } from "@markartland/shared/assetMentions";
import { renderAssetMentionParts } from "@markartland/shared/assetMentions";
import React from "react";

export function AssetMentionText({
  text,
  catalog,
  className,
}: {
  text: string;
  catalog: AssetMentionCatalogItem[];
  className?: string;
}) {
  const parts = renderAssetMentionParts(text, catalog);
  if (parts.length === 0) return <span className={className}>{text}</span>;
  let textOffset = 0;
  return (
    <span className={className}>
      {parts.map((part) => {
        const partOffset = textOffset;
        textOffset += part.text.length;
        return part.type === "mention" ? (
          <mark
            key={`${part.assetKind}:${part.assetId}:${partOffset}`}
            className="rounded-mark bg-accent-soft px-1 py-0.5 text-accent-fg"
            title={`@${part.text}`}
          >
            @{part.text}
          </mark>
        ) : (
          <span key={`text:${partOffset}`}>{part.text}</span>
        );
      })}
    </span>
  );
}
