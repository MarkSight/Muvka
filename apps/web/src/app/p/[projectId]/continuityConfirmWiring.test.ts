/**
 * 资产生成入口的连贯性确认接线守卫（源码文本断言）。
 *
 * 为什么读源码而不是逐个渲染：这 6 个入口分散在制作页、资产页与 4 个组件里，逐个挂载要各备一套查询与
 * SSE；这里要守的是「每个入口都调了同一个编排、都渲染了自己的确认框」这类结构事实，源码断言更直接。
 * 守护的契约：任何走 `assets/generate` 的入口都必须把提交交给 `submitWithContinuityConfirmation`，
 * 并渲染 `useConfirm` 的 `dialog`——漏掉任意一处，用户就会在 `warn` 档分集里看到那句错误文案却无处确认，
 * 生成永远发不出去。确认框正文走专用 key（`t.continuityConfirmBody`），不借用错误条文案
 * `errContinuityRequiresConfirmation`——后者同时是失败陈述，用作弹框提问读起来不像在问用户。
 * 行为细节由 `lib/client/continuityConfirm.test.ts` 与
 * `production/productionAssetsGenerate.test.tsx` 覆盖。
 * 回归来源：docs/fixlog/2026-10-09-资产生成入口连贯性确认接线.md；
 * 正文分离：docs/fixlog/2026-10-09-连贯性确认框正文与错误条文案分离.md。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { describe, expect, it } from "vitest";

function read(relative: string): string {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
}

/** 每个必须接线的生成入口；路径相对本文件。 */
const ENTRIES: Array<{ name: string; file: string }> = [
  { name: "制作页资产区", file: "./production/page.tsx" },
  { name: "资产页", file: "./assets/page.tsx" },
  { name: "资产卡", file: "../../../components/AssetCardProcessing.tsx" },
  { name: "画布", file: "../../../components/canvas/InfiniteCanvas.tsx" },
  { name: "资产引用面板", file: "../../../components/assets/AssetReferencePanel.tsx" },
  { name: "视觉连贯性面板", file: "../../../components/production/VisualContinuityPanel.tsx" },
];

describe("asset generation entries wire the continuity confirmation flow", () => {
  it.each(ENTRIES)("$name 调用共享编排并渲染确认框", ({ file }) => {
    const source = read(file);
    expect(source).toContain("submitWithContinuityConfirmation(");
    expect(source).toContain("acknowledgeEpisodeContinuity(");
    expect(source).toContain("t.continuityConfirmGenerate");
    // 弹框正文走专用 key，不借用错误条文案；退回 `errContinuityRequiresConfirmation` 即为回归。
    expect(source).toContain("t.continuityConfirmBody");
    // 确认框不渲染就永远不会出现（`useConfirm` 的 dialog 必须在组件树里）。
    expect(source).toMatch(/\{dialog\}|\{confirmDialog\}|\{assetConfirmDialog\}/);
  });

  it("分镜图与视频轨两处既有弹窗也带宾语按钮文案，6 处一致", () => {
    const source = read("./production/page.tsx");
    // 两处调用点各传一次 `continuityConfirmGenerate`：分镜的 `submitImages` 与视频轨的
    // `retryContinuityConfirmationFailures`（资产区那处由上面的用例覆盖）。
    expect(source.match(/continuityConfirmGenerate/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
  });

  it("确认按钮文案三语齐备且各不相同", () => {
    const labels = [
      DICTIONARIES.en.continuityConfirmGenerate,
      DICTIONARIES.zh.continuityConfirmGenerate,
      DICTIONARIES.ja.continuityConfirmGenerate,
    ];
    for (const label of labels) expect(label.trim().length).toBeGreaterThan(0);
    expect(new Set(labels).size).toBe(3);
  });

  it("regression: 确认框正文与错误条文案分离且三语齐备（2026-10-09）", () => {
    for (const locale of ["en", "zh", "ja"] as const) {
      const { continuityConfirmBody, errContinuityRequiresConfirmation } = DICTIONARIES[locale];
      expect(continuityConfirmBody.trim().length).toBeGreaterThan(0);
      // 正文是给弹框的请求；错误条版是失败陈述。两者退回共用一句即为回归。
      expect(continuityConfirmBody).not.toBe(errContinuityRequiresConfirmation);
    }
  });
});
