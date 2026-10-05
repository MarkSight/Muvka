import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * 取 `function <声明>` 之后到下一个顶层函数声明之前的源码。
 *
 * 用代码边界当锚点：注释里的分节线改措辞就会失配，而失配时 `indexOf` 返回 -1，
 * `slice` 会一路取到文件末尾，断言会悄悄变宽。
 */
function functionSlice(source: string, declaration: string): string {
  const start = source.indexOf(declaration);
  const end = source.indexOf("\nfunction ", start + 1);
  return source.slice(start, end === -1 ? undefined : end);
}

/**
 * T-E04-F05-014 视觉一致性守卫（资产与分支图）。
 *
 * 锁住 docs/design-rules/DESIGN.md 里三条由页面自己负责的规则：
 *
 * 1. §7.4 末行「数值由 `mediaPreviewLayout.ts` 暴露 `mediaGridMinColumn(ratio, tier)`，
 *    页面不写死」——资产网格的最小列宽只能来自 `mediaGridMinColumn`，不得出现
 *    `minmax(168px…)` 这类写死表值。
 * 2. §5.1 两步裁决：资产卡是 container 12（`rounded-xl`），卡内画框是 inner 8
 *    （`rounded-lg`），标签面板是 pill（`rounded-full`）。
 * 3. §7.3 F2 + 2026-09-22 契约第 2 条：页面不得在外层再套 `aspect-ratio`，
 *    画框唯一 owner 是 `MediaPreview`。
 *
 * 这些断言全部只读源码字符串，属既有契约测试（assetPreviewConsistency /
 * crossProjectImportUi）的同一风格，不触碰 props / 数据流 / 条件渲染。
 */
const source = readFileSync(fileURLToPath(new URL("./page.tsx", import.meta.url)), "utf8");
const tagPanel = readFileSync(
  fileURLToPath(new URL("../../../../components/assets/AssetTagPanel.tsx", import.meta.url)),
  "utf8",
);
const createDialog = readFileSync(
  fileURLToPath(new URL("../../../../components/assets/CreateAssetDialog.tsx", import.meta.url)),
  "utf8",
);
const referencePanel = readFileSync(
  fileURLToPath(new URL("../../../../components/assets/AssetReferencePanel.tsx", import.meta.url)),
  "utf8",
);

/** 所有 `className="…"` / `className={`…`}` 字面量桶。 */
function classBuckets(text: string): string[] {
  const re = /className\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|\{`((?:[^`\\]|\\.)*)`\})/g;
  return [...text.matchAll(re)].map((m) => m[1] ?? m[2] ?? m[3] ?? "");
}

describe("T-E04-F05-014 §7.4 资产网格列宽来自 mediaGridMinColumn", () => {
  it("imports mediaGridMinColumn instead of hardcoding the §7.4 table", () => {
    expect(source).toContain('from "@/components/mediaPreviewLayout"');
    expect(source).toContain("mediaGridMinColumn(");
  });

  it("does not hardcode any §7.4 minimum column width in the asset grid", () => {
    // §7.4 表值 desktop 168/184/200/232/264/320、mobile 140/150/156/160。
    const hardcoded = /minmax\(\s*\d+px/.exec(source);
    expect(hardcoded).toBeNull();
    expect(source).not.toMatch(/grid-template-columns:\s*repeat/);
  });

  it("feeds a mediaGridMinColumn-derived custom property into the grid style", () => {
    expect(source).toContain("--asset-grid-min");
    // 该自定义属性在 grid style 对象里由 gridColumn.minPx 解析后写入。
    expect(source).toMatch(/["']--asset-grid-min["']\s*as string\]:\s*`\$\{\s*gridColumn\.minPx/);
    expect(source).toContain("mediaGridMinColumn(ratio, viewportTier)");
    // 网格列定义消费该变量（数值只有一个 owner）。
    expect(source).toMatch(/repeat\(auto-fill,\s*minmax\(var\(--asset-grid-min\)/);
  });

  it("resolves the grid row against the §7.4 collection ratio, not the viewport", () => {
    // §7.3「同一集合共用一个视口比例」：集合比例 = 项目/轨道比例或资产设定图比例。
    expect(source).toMatch(/mediaGridMinColumn\(/);
    expect(source).toContain("useViewportTier(");
  });
});

describe("T-E04-F05-014 §5.1 资产卡 container 12 / 画框 inner 8", () => {
  it("asset card is a 12px container and never uses a forbidden radius", () => {
    const card = functionSlice(source, "function AssetCard");
    expect(card).toContain("rounded-xl");
    expect(card).not.toMatch(/\brounded(?![-a-z])/);
    expect(card).not.toMatch(/\brounded-(?:sm|md|2xl|3xl)\b/);
  });

  it("keeps the in-card media frame at inner 8 via the shared rail", () => {
    const card = functionSlice(source, "function AssetCard");
    // 唯一画框 owner 仍是 AdaptiveMediaRail → MediaPreview(frame="card")。
    expect(card).toContain("<AdaptiveMediaRail");
    const rail = readFileSync(
      fileURLToPath(new URL("../../../../components/AdaptiveMediaRail.tsx", import.meta.url)),
      "utf8",
    );
    expect(rail).toContain("rounded-lg");
    expect(rail).toContain('frame="card"');
  });

  it("pages never re-declare an outer aspect-ratio (2026-09-22 contract §2)", () => {
    expect(source).not.toMatch(/aspect-ratio/);
    expect(source).not.toContain("aspect-[");
    expect(source).not.toContain("aspect-video");
  });

  it("tag panel chips are pills, with no forbidden radius anywhere", () => {
    const buckets = classBuckets(tagPanel);
    expect(buckets.some((c) => c.includes("rounded-full"))).toBe(true);
    for (const bucket of buckets) {
      expect(bucket).not.toMatch(/\brounded(?![-a-z])/);
      expect(bucket).not.toMatch(/\brounded-(?:sm|md|2xl|3xl)\b/);
    }
  });

  it("create dialog uses the §5.6 form width and the shared modal owner", () => {
    expect(createDialog).toContain("useModalDialog");
    expect(createDialog).toMatch(/min\(460px,\s*(?:calc\()?100vw - 32px/);
    expect(createDialog).toContain("rounded-xl");
    expect(createDialog).not.toMatch(/\brounded-(?:sm|md|2xl|3xl)\b/);
  });

  it("create dialog stays closable by Esc and cancel without a top-right × (§5.6)", () => {
    expect(createDialog).toContain("onCancel={onClose}");
    expect(createDialog).toMatch(/useModalDialog\(true,\s*onClose\)/);
    expect(createDialog).toMatch(/className="btn btn-outline" onClick=\{onClose\}/);
    expect(createDialog).not.toMatch(/aria-label=\{t\.close\}/);
  });

  it("reference panel reuses the shared modal owner and §5.6 width, no raw dialog", () => {
    expect(referencePanel).toContain("useModalDialog");
    expect(referencePanel).toMatch(/min\(\d+px,\s*(?:calc\()?100vw - 32px/);
    expect(referencePanel).toContain("rounded-xl");
    expect(referencePanel).not.toMatch(/\brounded-(?:sm|md|2xl|3xl)\b/);
  });
});

describe("T-E04-F05-014 §2.4/§2.6 状态与分类色", () => {
  it("reference panel status chips use registered status tokens, not raw palette", () => {
    const chips = referencePanel.slice(referencePanel.indexOf("const statusChips"));
    expect(chips).toContain("status-success");
    expect(chips).toContain("status-warning");
    expect(chips).toContain("status-danger");
    expect(chips).toContain("status-awaiting");
    expect(chips).not.toMatch(/bg-(?:emerald|amber|red|orange)-\d/);
  });

  it("asset types are not colour-coded (§2.6 末行): no kind-* on character/scene/prop", () => {
    expect(source).not.toMatch(/kind-(?:video|image|audio|text|reference)/);
  });
});
