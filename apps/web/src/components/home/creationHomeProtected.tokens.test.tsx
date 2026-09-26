import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CreationAssetInspector } from "./CreationAssetInspector";
import { CreationScopeShelf } from "./CreationScopeShelf";

/**
 * T-E04-F09-018 创作首页与生成组件（§12 protected 面）视觉契约测试。
 *
 * 两个方向同时锁：
 *  ① 正向 —— 迁移确实把字号 rem 字面量、非白名单圆角、硬编码动效时长与非品牌
 *     中性色收到了 token / §3.2 / §5.1 / §6.2 登记值上；
 *  ② 反向 —— §12 登记的品牌例外**仍在**（品牌三色重映射、Hero 径向渐变、
 *     玻璃卡 backdrop-filter/0 18px 48px 阴影/24px 圆角/1040 上限、提交按钮
 *     品牌色），防止迁移把品牌例外一起误删；
 *  ③ 几何 —— 232/248/360/1040/44 与 viewportModel 断点逐字未动
 *     （880 → 1040 是 20260925 反馈的登记加宽）。
 *
 * 规范数值以 apps/web/src/app/tokens.css 为真相（§3.2 / §5.1 / §6.2 / §11.5）。
 * 20260925 composer 重设计合并后，本面登记外观以重设计值为准（24px 模糊/
 * 24px 圆角/纯色提交按钮/无渐变标题字），视觉规范原文的 28px/26px/渐变三件套
 * 是迁移前旧外观，不再适用。
 */

const cssSource = readFileSync(new URL("./creationHome.css", import.meta.url), "utf8");

/** 剥掉 CSS 块注释：注释里的规范引用不应参与断言（与 D-010 既有断言同款口径）。 */
const css = cssSource.replace(/\/\*[\s\S]*?\*\//g, "");

/**
 * 取某个选择器的声明体。选择器可以是逗号列表的一项（例如
 * `.creation-empty-composer-card,\n.creation-composer-dock-card { … }`），
 * 也可以是伪元素（`.creation-hero::before { … }`）。
 *
 * 逗号列表常常跨行书写，因此先把「选择器列表 {」这一段整体归一成单行，
 * 再按选择器精确匹配，避免把上一行的兄弟选择器误当成同一条规则。
 */
function ruleBody(selector: string): string {
  const flat = css.replace(/\s*\n\s*/g, " ");
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // 选择器可以位于逗号列表的任意位置（`.a, .b { … }` / `.a,\n.b { … }`），
  // 因此允许匹配项左右各有一段逗号分隔的同级选择器。
  const re = new RegExp(
    `(?:^|[{}])\\s*(?:[^{},]*,\\s*)*${escaped}\\s*(?:\\s*,\\s*[^{},]+)*\\{([^{}]*)\\}`,
    "m",
  );
  return re.exec(flat)?.[1] ?? "";
}

// ---------------------------------------------------------------------------
// ① 正向：中性色 / 字号 / 圆角 / 动效 的 token 归一
// ---------------------------------------------------------------------------

describe("creationHome.css 中性色归一（§2.1/§2.2/§2.3/§12）", () => {
  it("页面底与顶栏改用 §2.1 层面 token，不再读 Tier-2 旧 alias", () => {
    // §2.1：页面底 = --mal-surface，顶栏 = --mal-panel。
    expect(ruleBody(".creation-shell")).toContain("background: rgb(var(--mal-surface))");
    expect(ruleBody(".creation-topbar")).toContain("background: rgb(var(--mal-panel))");
    expect(ruleBody(".creation-topbar")).toContain(
      "border-bottom: 1px solid rgb(var(--mal-border))",
    );
    // shell 不得再读已退役的 --color-surface / --color-edge 中性 alias。
    expect(ruleBody(".creation-shell")).not.toContain("var(--color-surface)");
    expect(ruleBody(".creation-topbar")).not.toContain("var(--color-edge)");
  });

  it("文字层级改用 §2.2 token：heading / primary / secondary / tertiary", () => {
    expect(ruleBody(".creation-topbar-title")).toContain("color: rgb(var(--mal-text-heading))");
    expect(ruleBody(".creation-hero-tagline")).toContain("color: rgb(var(--mal-text-secondary))");
    expect(ruleBody(".creation-workspace-restore-state")).toContain(
      "color: rgb(var(--mal-text-tertiary))",
    );
    expect(ruleBody(".creation-inspector-empty")).toContain("color: rgb(var(--mal-text-tertiary))");
    // 旧 zinc alias 不再出现在中性文字上。
    expect(ruleBody(".creation-hero-tagline")).not.toContain("var(--color-zinc-400)");
    expect(ruleBody(".creation-workspace-restore-state")).not.toContain("var(--color-zinc-500)");
  });

  it("状态语义改用 §2.4 status token，不再借用 accent/warn/positive 表达状态", () => {
    // 20260925 重设计后 warning/danger 由组件层 Tailwind status 类表达
    // （下方 ④ 的 CreationSessionRail 源码契约锁定 text-status-{warning,danger}-fg），
    // CSS 侧的状态色只剩时间线状态点。
    // 生成中状态点由 §2.4 running 橙表达（既有 --color-accent 蓝不再兼作状态）。
    expect(css).toContain("--mal-status-running");
    expect(
      ruleBody(
        '.creation-timeline-request[data-request-state="running"] .creation-timeline-state::before',
      ),
    ).toContain("rgb(var(--mal-status-running))");
  });

  it("媒体叠加层改用 §2.5 固定色，不写裸 rgb() 字面量", () => {
    // §2.5 / D-007：叠在媒体画面上的一切用固定色。20260925 重设计后本面的
    // 媒体叠加是牌堆缩略图的放大预览角标（压在恒暗 scrim 上）。删除确认
    // 的 danger 语义同样由组件层 status token 表达（④ 源码契约）。
    const tag = ruleBody(".generation-composer-thumb-zoom-tag");
    expect(tag).toContain("var(--mal-media-scrim)");
    expect(tag).toContain("var(--mal-media-overlay-fg)");
    expect(tag).not.toMatch(/rgb\(\s*0\s+0\s+0/);
    expect(tag).not.toMatch(/rgb\(\s*255\s+255\s+255/);
  });

  it("遮罩改用 §2.5 --mal-overlay-modal，抽屉阴影改用 §6.3 登记阴影", () => {
    expect(ruleBody(".creation-scrim")).toContain("var(--mal-overlay-modal)");
    expect(ruleBody('.creation-shell[data-inspector-open="true"] .creation-inspector')).toContain(
      "var(--mal-shadow-drawer)",
    );
  });
});

describe("creationHome.css 字号归一（§3.2 白名单）", () => {
  it("所有 font-size 都落在 --text-n 白名单上（clamp 仅限登记 Hero 标题）", () => {
    const sizes = [...css.matchAll(/font-size:\s*([^;]+);/g)].map((m) => (m[1] ?? "").trim());
    expect(sizes.length).toBeGreaterThan(40);
    const offenders = sizes.filter(
      (value) => !/^var\(--text-(?:10|11|12|13|14|15|16|18|20|24|28)\)$/.test(value),
    );
    // 唯一允许的例外：§3.2「品牌面（§12）的 Hero 标题可用 clamp()，仅限登记文件」。
    // 20260925 重设计按反馈缩小了 Hero 字号（clamp(2rem, 4.2vw, 2.875rem)）。
    expect(offenders).toEqual(["clamp(2rem, 4.2vw, 2.875rem)"]);
  });

  it("Hero 标题保留登记 clamp（既有 CreationWorkspace tripwire 依赖）", () => {
    expect(ruleBody(".creation-hero-title")).toMatch(/font-size:\s*clamp\(/);
  });
});

describe("creationHome.css 圆角归一（§5.1 三档 8/12/pill）", () => {
  it("border-radius 只取白名单值（玻璃卡 24px 为 §12 登记例外）", () => {
    const allowed = new Set([
      "0",
      "2px",
      "4px",
      "8px",
      "12px",
      "999px",
      "9999px",
      "50%",
      "inherit",
    ]);
    const radii = [...css.matchAll(/border-radius:\s*([^;]+);/g)].map((m) =>
      (m[1] ?? "").trim().split(/\s+/).filter(Boolean),
    );
    expect(radii.length).toBeGreaterThan(20);
    // §12 登记品牌例外：composer 玻璃卡的 24px 圆角随玻璃卡一起保留，仅此一处
    // （20260925 重设计的登记值；视觉规范原文的 26px 是迁移前旧外观）。
    const brandException = new Set(["24px"]);
    const offenders = radii.filter((parts) =>
      parts.some((p) => !allowed.has(p) && !brandException.has(p)),
    );
    expect(offenders).toEqual([]);
    const exceptions = radii.filter((parts) => parts.some((p) => brandException.has(p)));
    expect(exceptions).toEqual([["24px"]]);
  });

  it("卡片/面板容器归 12，内层媒体画框与小格归 8", () => {
    expect(ruleBody(".creation-timeline-request")).toContain("border-radius: 12px");
    expect(ruleBody(".generation-composer-menu")).toContain("border-radius: 12px");
    expect(ruleBody(".generation-composer-advanced-panel")).toContain("border-radius: 12px");
    expect(ruleBody(".asset-picker-card")).toContain("border-radius: 8px");
    expect(ruleBody(".generation-composer-thumb img")).toContain("border-radius: 8px");
  });
});

describe("creationHome.css 动效归一（§6.2 token）", () => {
  it("transition/animation 的时长一律走 --motion-* token（无登记裸时长例外）", () => {
    const motionLines = css
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => /\b(transition|animation):/.test(line));
    expect(motionLines.length).toBeGreaterThan(15);
    const offenders = motionLines.filter((line) => /\b\d+(?:\.\d+)?m?s\b/.test(line));
    // 20260925 重设计没有登记的裸时长品牌动效（视觉规范原文的 aurora /
    // title-sweep / spark 高光滑动不在本面实现里），全部走 motion token。
    expect(offenders).toEqual([]);
  });

  it("cubic-bezier 字面量一律走 --motion-ease-* token", () => {
    expect(css).not.toContain("cubic-bezier(");
    expect(css).toContain("var(--motion-ease-move)");
  });

  it("reduced-motion 降级块仍在", () => {
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
  });
});

// ---------------------------------------------------------------------------
// ② 反向：§12 登记的品牌例外必须仍然存在
// ---------------------------------------------------------------------------

describe("§12 protected：登记的品牌例外未被迁移误删", () => {
  it("品牌三色重映射仍在 .creation-shell 根类下（§11.5 局部主题化）", () => {
    const shell = ruleBody(".creation-shell");
    expect(shell).toContain("--color-accent: var(--color-art-primary)");
    expect(shell).toContain("--color-accent-foreground: var(--color-art-ink)");
    expect(shell).toContain("--color-accent-warm: var(--color-art-secondary)");
    expect(shell).toContain("--color-accent-cool: var(--color-art-tertiary)");
  });

  it("Hero 径向渐变背景仍在（§12 允许例外）", () => {
    const hero = ruleBody(".creation-hero");
    expect(hero).toContain("radial-gradient(");
    // 20260925 重设计的 Hero 渐变以品牌 accent 拉出两团光晕（不再用三色）。
    expect(hero).toContain("var(--color-accent)");
  });

  it("Hero 标题保持 token 纯色与登记 clamp，无渐变字/光扫", () => {
    const title = ruleBody(".creation-hero-title");
    expect(title).toContain("color: rgb(var(--mal-text-heading))");
    expect(title).toMatch(/font-size:\s*clamp\(/);
    // 20260925 重设计移除了渐变字与一次性光扫，标题是纯 heading 色。
    expect(title).not.toContain("gradient(");
    expect(css).not.toContain("creation-title-sweep");
  });

  it("composer 玻璃卡三要素仍在：24px 模糊 / hairline 描边 / 0 18px 48px 阴影", () => {
    const card = ruleBody(".creation-empty-composer-card");
    expect(card).toContain("backdrop-filter: blur(24px)");
    expect(card).toContain("0 18px 48px");
    expect(card).toContain("border-radius: 24px");
    expect(card).toContain("max-width: 1040px");
    expect(card).toContain("border: 1px solid rgb(var(--mal-border))");
    // dock 变体与空态卡共用同一份玻璃规格。
    expect(css).toContain(".creation-composer-dock-card");
  });

  it("提交按钮品牌色仍在（§12 允许例外）", () => {
    const submit = ruleBody(".generation-composer-submit");
    // 20260925 重设计：提交按钮是纯品牌色圆形按钮（无渐变、无高光滑动）。
    expect(submit).toContain("background: rgb(var(--color-accent))");
    expect(submit).toContain("color: rgb(var(--color-accent-foreground))");
  });

  it("shell 之外不得新增品牌三色使用（§12 不允许）", () => {
    // 品牌三色只允许出现在 .creation-shell 的品牌重映射与 Hero/composer 例外块里；
    // 时间线/候选卡/资产检查器内不得出现渐变。
    for (const scope of [
      ".creation-timeline-request",
      ".creation-candidate-card",
      ".creation-inspector-panel",
      ".space-record",
      ".space-asset",
    ]) {
      expect(ruleBody(scope)).not.toContain("gradient(");
    }
  });
});

// ---------------------------------------------------------------------------
// ③ 几何与断点：232/248/360/880/44 与 reduced-motion 未被触碰
// ---------------------------------------------------------------------------

describe("布局几何与断点未被迁移触碰（P5）", () => {
  it("232/248/360/1040 与 viewportModel 断点逐字保留", () => {
    expect(css).toContain("grid-template-columns: 232px minmax(0, 1fr)");
    expect(css).toContain("grid-template-columns: 232px minmax(640px, 1fr)");
    expect(css).toContain("grid-template-columns: 248px minmax(640px, 1fr)");
    // 20260925 反馈：composer 玻璃卡上限由 880 加宽到 1040（by request）。
    expect(css).toContain("max-width: 1040px");
    expect(css).toContain("width: 360px");
    expect(css).toContain("@media (min-width: 768px) and (max-width: 1023.98px)");
    expect(css).toContain("@media (min-width: 1024px) and (max-width: 1439.98px)");
    expect(css).toContain("@media (min-width: 1440px)");
    expect(css).toContain("@media (max-width: 767.98px)");
  });

  it("44px 触控热区数量未减少（§4.2 / D-018）", () => {
    const count = (css.match(/min-height: 44px/g) ?? []).length;
    expect(count).toBeGreaterThanOrEqual(12);
  });

  it("比例示意框死 CSS 规则已全部删除", () => {
    // 20260925 重设计后比例选择不再使用示意框：AspectGlyph 一族三条选择器
    // 在本面 CSS 里全部无引用、全部不得回潮。
    expect(cssSource).not.toContain(".gc-aspect-box");
    expect(cssSource).not.toContain(".gc-aspect-glyph");
    expect(cssSource).not.toContain(".gc-aspect-panel");
  });
});

// ---------------------------------------------------------------------------
// ④ TSX owner 文件的真实 DOM className 契约
// ---------------------------------------------------------------------------

describe("home/generation 组件的中性色与状态 token（真实 DOM）", () => {
  it("CreationAssetInspector 归档错误用 §2.4 danger token，不再用 Tailwind 原色", () => {
    const html = renderToStaticMarkup(
      <CreationAssetInspector
        version={{
          id: "mv_1",
          displayName: null,
          mediaKind: "video",
          mediaType: "video/mp4",
          byteLength: 1_258_291,
          width: 1920,
          height: 1080,
          durationMs: 5000,
          fps: 24,
          hasAudioTrack: true,
          createdAt: Date.UTC(2026, 0, 1),
          sourceKind: "generation_output",
        }}
        availableProjects={[{ id: "prj_1", name: "Game promo" }]}
        selectedProjectId="prj_1"
        onProjectChange={() => {}}
        preview={null}
        archiveError={true}
        onArchivePreview={() => {}}
      />,
    );
    expect(html).toContain("creation-inspector-archive-error");
    // D-006 / E04 迁移映射：状态色一律走 status token，禁止 Tailwind 原色类。
    expect(html).not.toMatch(/text-red-\d/);
    expect(html).toContain("text-status-danger-fg");
  });

  it("CreationScopeShelf 未提交态的卡片不使用 Tailwind 原色类", () => {
    const html = renderToStaticMarkup(
      <CreationScopeShelf
        committed={false}
        selectedScope={{ kind: "private" }}
        projects={[
          {
            id: "prj_alpha",
            name: "Alpha",
            projectType: "comic_drama",
            sceneLabel: "竖屏短剧",
            latestActivityAt: Date.UTC(2026, 0, 1),
            accessible: true,
          },
        ]}
      />,
    );
    expect(html).toContain("creation-scope-shelf");
    expect(html).not.toMatch(
      /\b(?:text|bg|border|ring|fill|stroke)-(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|neutral|stone)-\d{2,3}\b/,
    );
  });

  it("CreationSessionRail 的载入失败与删除确认改走 status token（源码契约）", () => {
    const railSource = readFileSync(new URL("./CreationSessionRail.tsx", import.meta.url), "utf8");
    expect(railSource).not.toMatch(/text-amber-\d/);
    expect(railSource).not.toMatch(/border-amber-\d/);
    expect(railSource).not.toMatch(/bg-amber-\d/);
    expect(railSource).not.toMatch(/text-red-\d/);
    expect(railSource).not.toMatch(/border-red-\d/);
    expect(railSource).not.toMatch(/bg-red-\d/);
    expect(railSource).not.toMatch(/text-\[\d+px\]/);
    expect(railSource).not.toMatch(/\brounded-md\b/);
    // 语义：载入失败/过期 = warning，删除确认 = danger。
    expect(railSource).toContain("text-status-warning-fg");
    expect(railSource).toContain("text-status-danger-fg");
  });
});
