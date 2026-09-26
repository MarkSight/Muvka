/**
 * 提示词里 `@` 资产提及的行内高亮。
 *
 * 数据通道：props 的 `text` 与 `catalog` 都由父页面给出（生产页把资产与衍生资产拼成目录），
 * 匹配与切分调用 `@markartland/shared/assetMentions` 的 `renderAssetMentionParts`，本组件不发请求。
 * 边界：识别不了的 token 保持普通文本（不报错、不高亮）；提及目录的拼装归父页面。
 * 状态集合：没有 loading / empty / error 分支；无匹配时原样输出整段文本。
 * 响应式：无专有断点，行内排版随父级。动画：无。
 */

import type { AssetMentionCatalogItem } from "@markartland/shared/assetMentions";
import { renderAssetMentionParts } from "@markartland/shared/assetMentions";
import React from "react";

/**
 * 渲染带提及高亮的文本：命中的提及包成 `<mark>`，其余按纯文本段落输出。
 *
 * 命中的资产用目录项的名称显示（不是原始 token）。片段的 key 用「类型:id:渲染偏移」拼成，偏移是
 * 渲染片段的累计长度，只用于同级唯一；重复提及同一资产时 key 不冲突。
 */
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
