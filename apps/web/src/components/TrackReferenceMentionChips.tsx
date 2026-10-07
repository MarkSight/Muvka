/**
 * 视频轨输入引用 chip：在轨道行内展示这条轨用到的资产、分镜首尾帧与音频。
 *
 * 数据通道：`promptGeneration` 解析出的 `trackReferences`（随轨道查询接口下发）→ `production/page.tsx`
 * 按轨道分组 → 本组件。只读 props，不发请求、不缓存；引用数据由 `promptGeneration` 拥有。
 * 渲染状态：`refs` 为空返回 `null`，不占位也不给空提示。
 * 边界：解析不到展示文本的 `asset`/`derived_asset` 引用整条不显示（目录里找不到对应资产时不留残壳）；
 * `audio` 引用解析不到时退回纯文本标签 `t.audio`，不隐藏。
 * 响应式：chip 容器用 `flex-wrap` 自行换行，无断点分支。无动画。
 */
import type { AssetMentionCatalogItem } from "@markartland/shared/assetMentions";
import { resolveAssetLabel } from "@markartland/shared/assetMentions";
import React from "react";
import type { Dict } from "../lib/i18n/dictionaries";
import { AssetMentionText } from "./AssetMentionText";

/** 一条轨道引用解析结果。`sourceKind` 取值 `asset`/`derived_asset`/`storyboard_image`/`audio`。 */
export type TrackReferenceMention = {
  /** 引用归属的轨道；调用方按它分组后再传入，组件内不再过滤。 */
  videoTrackId: string;
  /** 引用来源类型，见类型说明。 */
  sourceKind: string;
  /** 来源实体 id：`asset`/`derived_asset`/`audio` 是资产 id，`storyboard_image` 是分镜 id。 */
  sourceId: string;
  /** 该引用在提示词里的角色，取值见 `referenceRoleLabel` 的 switch；未知值落到 `t.reference`。 */
  role: string;
  /** 同一轨内引用去重与同源多角色的排序位，仅在 chip 的 React key 里参与判重。 */
  order: number;
  /** 置为 `three_view_fallback` 表示该角色只有三视图整图、没有身位衍生行，画面身份一致性有风险。 */
  referenceWarning?: "three_view_fallback";
};

/** `mention` 由 `AssetMentionText` 渲染资产高亮；`plain` 是无法解析资产时的文案兜底。 */
type TrackReferenceDisplay = { kind: "mention"; text: string } | { kind: "plain"; label: string };

/**
 * 把一条引用解析成 chip 的展示内容。
 *
 * 返回 `null` 表示这条引用不该渲染（资产不在当前可见目录里），调用方需要跳过它。
 * 只有 `audio` 分支在解析失败时仍有兜底文案，见文件头「边界」段。
 */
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

/**
 * 把引用角色映射成行内文案。
 *
 * 角色是服务端定的字符串集合，新增角色而这里没同步时会落到 `t.reference`，不会崩。
 */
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

/**
 * 渲染一条轨道的全部引用 chip。
 *
 * 纯展示：无内部状态、无请求；同一资产可在一条轨里以不同角色出现多次，key 里的 `role` 与 `order`
 * 就是为这种重复准备的。
 * 引用带 `three_view_fallback` 警告时附上 `t.threeViewMentionWarning`，提示画面可能出现并排三人。
 */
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
        // 首帧 / 尾帧引用的对象文案与角色文案同字，只显示一次，否则出现「First frame First frame」。
        const redundant = display.kind === "plain" && display.label === role;
        const title =
          display.kind === "mention" || redundant ? undefined : `${role} ${display.label}`;
        const warning =
          ref.referenceWarning === "three_view_fallback" ? t.threeViewMentionWarning : null;
        return (
          <span
            key={`${ref.sourceKind}:${ref.sourceId}:${ref.role}:${ref.order}`}
            className="chip rounded-keycap bg-chip text-fg-muted"
            title={title}
          >
            {role}
            {redundant ? null : (
              <>
                {" "}
                {display.kind === "mention" ? (
                  <AssetMentionText text={display.text} catalog={catalog} />
                ) : (
                  display.label
                )}
              </>
            )}
            {warning && <span className="ml-1 text-status-warning-fg">{warning}</span>}
          </span>
        );
      })}
    </div>
  );
}
