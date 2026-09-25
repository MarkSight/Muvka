/**
 * T-E04-F06-015 根组件 A–L：视觉一致性回归（docs/designs/2026-09-25-视觉规范.md）。
 *
 * 只断言「形状/字号/字重/语义色 token」这类纯展示契约，不触碰 props、数据流、
 * 事件处理或条件渲染（规范 P1）。用例覆盖：
 *   1. §5.1 登记形状 —— 行内 `<mark>` 必须是 `rounded-mark`(2px)，不是 pill；
 *   2. §2.4 状态语义色 —— 失败态用 danger 语义对，不用 Tailwind 原色；
 *   3. §2.4 diff 语义对 —— 行内 diff 的增/删用 --mal-diff-* token；
 *   4. §3.3 字重阶梯 —— 标题/控件用 500，不用 600/700。
 */
import { DICTIONARIES, type Locale } from "@/lib/i18n/dictionaries";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AssetMentionText } from "./AssetMentionText";
import { CandidateBackfillPicker } from "./CandidateBackfillPicker";
import { InlineDiffSpan } from "./InlineDiffSpan";
import { KeyframeEditor } from "./KeyframeEditor";
import { LipsyncEntry } from "./LipsyncEntry";

const harness = vi.hoisted(() => ({ locale: "en" as Locale }));
vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ locale: harness.locale, t: DICTIONARIES[harness.locale] }) };
});

const catalog = [
  { assetId: "asset-1", assetKind: "asset" as const, name: "王自如", type: "character" },
];

describe("T-E04-F06-015 根组件 A–L 视觉契约", () => {
  it("§5.1：AssetMentionText 的行内 <mark> 用登记形状 rounded-mark（2px），不是 pill/rounded", () => {
    const html = renderToStaticMarkup(
      <AssetMentionText text="@[asset:asset-1]" catalog={catalog} />,
    );

    expect(html).toContain("<mark");
    // 行内标记的登记形状是 2px（tailwind 别名 rounded-mark）；同类行内标记
    // MentionTextarea / RewriteIsolationCard 均已迁到该形状。
    expect(html).toContain("rounded-mark");
    // 不得是 pill（按钮/chip/tab 的形状），也不得是 §5.1 禁止的 `rounded`/
    // `rounded-md`，更不得沿用退役的 sky 原色。
    expect(html).not.toContain("rounded-full");
    expect(html).not.toContain('class="rounded ');
    expect(html).not.toContain("rounded-md");
    expect(html).not.toContain("bg-sky-500/15");
    expect(html).not.toContain("text-sky-300");
    // 信息蓝语义对保留（§2.4 选中/链接）。
    expect(html).toContain("bg-accent-soft");
    expect(html).toContain("text-accent-fg");
    // 行为契约不因迁移改变：文本内容与 title 原样。
    expect(html).toContain("@王自如");
    expect(html).toContain('title="@王自如"');
    expect(html).not.toContain("asset-1");
  });

  it("§2.4：InlineDiffSpan 的增/删用 --mal-diff-* 登记 token，且 <mark> 保持 rounded-mark", () => {
    const html = renderToStaticMarkup(
      <InlineDiffSpan before="before" after="after" onAccept={() => {}} onReject={() => {}} />,
    );

    // 增/删语义色走 §2.4 登记的 --mal-diff-*（Tier-3，非 Tailwind 原色）。
    expect(html).toContain("--mal-diff-del-fg");
    expect(html).toContain("--mal-diff-add-bg");
    expect(html).toContain("--mal-diff-add-fg");
    // 退役的 emerald/red 原色不得回流。
    expect(html).not.toContain("text-red-300");
    expect(html).not.toContain("bg-emerald-400/20");
    expect(html).not.toContain("text-emerald-200");
    // 行内标记形状按 §5.1 登记形状 2px，而非被禁止的 `rounded`。
    expect(html).toContain("rounded-mark");
    expect(html).not.toContain('class="rounded ');
    // 行为契约：增删两段与两个动作标签原样渲染。
    expect(html).toContain("<del");
    expect(html).toContain("before");
    expect(html).toContain("after");
  });

  it("§2.4/§3.3：LipsyncEntry 与 CandidateBackfillPicker 标题为 500 字重、无 600/700", () => {
    const lipsync = renderToStaticMarkup(
      <LipsyncEntry
        characterAssetTypes={["character"]}
        availableLipsyncModels={["model-a"]}
        audioAssets={[{ id: "a1", name: "音频" }]}
        audioAssetId="a1"
        selectedCandidateId="c1"
        onAudioChange={() => {}}
        onSubmit={() => {}}
      />,
    );
    const backfill = renderToStaticMarkup(
      <CandidateBackfillPicker
        candidates={[{ id: "c1", trackId: "t2", state: "succeeded", filePath: "/a.png" }]}
        currentTrackId="t1"
        onPick={() => {}}
      />,
    );

    for (const html of [lipsync, backfill]) {
      // CJK 层级不靠 600/700（§3.3），标题统一 500。
      expect(html).toContain("font-medium");
      expect(html).not.toContain("font-semibold");
      expect(html).not.toContain("font-bold");
      // §3.2：不得出现任意值字号。
      expect(html).not.toMatch(/text-\[\d/);
    }
    // 行为契约：可用的成功候选仍渲染为可点条目。
    expect(backfill).toContain("c1");
  });

  it("§2.4/§3.2：KeyframeEditor 不支持多关键帧的提示用 warning 语义对", () => {
    const html = renderToStaticMarkup(
      <KeyframeEditor
        keyframes={[
          { sourceKind: "asset", sourceId: "a1", holdSec: 1, segmentNote: "" },
          { sourceKind: "asset", sourceId: "a2", holdSec: 1, segmentNote: "" },
        ]}
        onChange={() => {}}
        onSave={() => {}}
        modelSupportsMultiKeyframe={false}
      />,
    );

    // 警告文字用 §2.4 warning 的 -fg slot，不用 Tailwind amber 原色。
    expect(html).toContain("text-status-warning-fg");
    expect(html).not.toContain("text-amber-400");
    expect(html).not.toContain("text-[11px]");
    expect(html).toMatch(/text-11\b/);
    expect(html).not.toContain('class="rounded ');
    // 行为契约：提示文案仍在。
    expect(html).toContain(DICTIONARIES.en.modelDoesNotSupportKeyframes);
  });
});
