/**
 * 视频轨道输入引用的展示回归测试（20260628 修复的防重复测试，见
 * `docs/fixlog/20260628-视频轨道输入引用高亮统一.md`）。
 *
 * 守护的契约：资产、衍生资产与已登记音频的轨道输入引用必须经统一 owner（`AssetMentionText` 解析
 * 规范 `@[asset:ID]`）渲染出共享的 `<mark>` 高亮，且不暴露内部 ID；分镜图、首帧/尾帧与未登记音频
 * 保持普通引用标签。原始失败：制作页本地组件自己拼 `@名称` 与 `text-sky-300`，颜色看着相近，
 * 显示契约却已脱离统一 owner。
 * 用 `renderToStaticMarkup` 的真实标记断言，而不是源码存在性——源码里调用了组件，不等于这条分支
 * 被渲染过（这正是 20260621 那次回归漏掉的部分）。
 * fixture：`catalog` 用 `李明` 对齐 fixlog 的断言口径；`sourceId` 故意取 `internal-asset-id-42`，
 * 用来证明输出里不含内部 ID。token 单一来源 `apps/web/src/app/tokens.css`。
 */
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DICTIONARIES } from "../lib/i18n/dictionaries";
import { TrackReferenceMentionChips, trackReferenceDisplay } from "./TrackReferenceMentionChips";

describe("TrackReferenceMentionChips", () => {
  it("regression: 轨道输入引用复用统一资产高亮且不暴露内部 ID（20260628）", () => {
    const html = renderToStaticMarkup(
      <TrackReferenceMentionChips
        refs={[
          {
            videoTrackId: "track-1",
            sourceKind: "asset",
            sourceId: "internal-asset-id-42",
            role: "reference",
            order: 0,
          },
        ]}
        catalog={[
          {
            assetId: "internal-asset-id-42",
            assetKind: "asset",
            name: "李明",
            type: "character",
          },
        ]}
        t={DICTIONARIES.zh}
      />,
    );

    expect(html).toContain("<mark");
    // §2.4 / §11.1：提及高亮用信息色 accent 对，不用已退役的裸 sky 调色板
    // （原 `bg-sky-500/15` + `text-sky-300`）。
    expect(html).toContain("bg-accent-soft");
    expect(html).toContain("text-accent-fg");
    expect(html).toContain("@李明");
    expect(html).not.toContain("internal-asset-id-42");
  });

  it("保留分镜图和未登记音频的普通引用标签", () => {
    expect(
      trackReferenceDisplay(
        {
          videoTrackId: "track-1",
          sourceKind: "storyboard_image",
          sourceId: "storyboard-1",
          role: "first_frame",
          order: 0,
        },
        [],
        DICTIONARIES.zh,
      ),
    ).toEqual({ kind: "plain", label: DICTIONARIES.zh.refFirstFrame });

    expect(
      trackReferenceDisplay(
        {
          videoTrackId: "track-1",
          sourceKind: "audio",
          sourceId: "missing-audio-id",
          role: "voice",
          order: 1,
        },
        [],
        DICTIONARIES.zh,
      ),
    ).toEqual({ kind: "plain", label: DICTIONARIES.zh.audio });
  });

  it("三视图回退参考显示并排三人的风险提示", () => {
    const html = renderToStaticMarkup(
      <TrackReferenceMentionChips
        refs={[
          {
            videoTrackId: "track-1",
            sourceKind: "asset",
            sourceId: "three-view-id",
            role: "reference_image",
            order: 0,
            referenceWarning: "three_view_fallback",
          },
        ]}
        catalog={[
          {
            assetId: "three-view-id",
            assetKind: "asset",
            name: "三视图角色",
            type: "character",
          },
        ]}
        t={DICTIONARIES.zh}
      />,
    );

    expect(html).toContain("参考为三视图，画面可能出现并排三人");
  });

  /*
   * F0 微缩略（docs/design-rules/DESIGN.md §5.1 登记形状 +
   * §7.3 档位表）：引用 token / @提及 chip 内的媒体微缩略图（≤40px）圆角固定
   * 4px，由登记形状承载；不得落到三档普通控件（pill/container/inner），也不得
   * 保留被禁止的 `rounded-md`。
   *
   * 本文件持有的是 chip 容器本身：chip 里嵌的是 F0 微缩略（而非独立卡片），
   * 因此容器圆角必须是登记形状 4px 而不是 pill/container。`AssetMentionText`
   * 内部的 `<mark>` 圆角归 T-E04-F06-015（A–L 根组件）持有，此处只对
   * TrackReferenceMentionChips 自己产出的类名做断言。
   */
  it("F0 微缩略：引用 chip 容器用登记形状圆角 4（§5.1 media-thumb-micro）", () => {
    const html = renderToStaticMarkup(
      <TrackReferenceMentionChips
        refs={[
          {
            videoTrackId: "track-1",
            sourceKind: "asset",
            sourceId: "micro-thumb-id",
            role: "reference",
            order: 0,
          },
        ]}
        catalog={[
          {
            assetId: "micro-thumb-id",
            assetKind: "asset",
            name: "李明",
            type: "character",
          },
        ]}
        t={DICTIONARIES.zh}
      />,
    );

    // chip 容器：登记形状 4px（`rounded-keycap`，与 media-thumb-micro 同为 4）。
    expect(html).toContain('class="chip rounded-keycap');
    // 不得是三档普通控件圆角，也不得是被禁止的 rounded-md。
    expect(html).not.toContain('class="chip rounded-full');
    expect(html).not.toContain('class="chip rounded-lg');
    expect(html).not.toContain('class="chip rounded-xl');
    expect(html).not.toContain("rounded-md");
  });
  it("regression: first_frame 参考标签只出现一次，不显示「First frame First frame」（F-115，2026-10-06）", () => {
    const html = renderToStaticMarkup(
      <TrackReferenceMentionChips
        refs={[
          {
            videoTrackId: "track-1",
            sourceKind: "storyboard_image",
            sourceId: "storyboard-1",
            role: "first_frame",
            order: 0,
          },
          {
            videoTrackId: "track-1",
            sourceKind: "storyboard_image",
            sourceId: "storyboard-2",
            role: "last_frame",
            order: 1,
          },
        ]}
        catalog={[]}
        t={DICTIONARIES.en}
      />,
    );
    expect(html.match(/First frame/g)).toHaveLength(1);
    expect(html.match(/Last frame/g)).toHaveLength(1);
  });
});
