/**
 * 主题 token 守卫（`docs/design-rules/DESIGN.md` §11.4、§13.1）：按源码文本读 `tokens.css`，
 * 断言两套主题的 Tier-1 槽位齐全、值合法、Tier-3 未被主题覆盖，并校验对比度与层级明度差。
 *
 * 为什么按源码文本断言：这些规则守的是 CSS 变量表本身（深浅两套值），出问题只会体现在渲染上，
 * 单测里没有浏览器；直接对文本断言最省事，也正好贴近改 token 的人会动的地方。
 * 守护的契约：Tier-1 槽位全集、0–255 三元组、Tier-3 保护名单、文字对比度（primary ≥ 7:1，
 * secondary/tertiary ≥ 4.5:1）、hover 与 chip 的 CIELAB 明度差、`globals.css` 的 Tier-2 别名
 * 都指向 `--mal-*`。规则清单与阈值见规范 §11.4（新增主题流程）与 §13.1（守卫清单）。
 *
 * 为什么手写解析器（不引新依赖）：`tokens.css` 是手写的小文件，只有三个顶层块——深色块
 * `:root, .dark, [data-theme="mal-dark"]`、
 * 浅色块 `.light, [data-theme="mal-light"]`，以及存放不随主题变化的 Tier-3 单例的裸 `:root`。
 * 按选择器切块、用正则取出 `--name: value;` 声明就够用，为它上完整 CSS AST 解析不划算。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// 两个源文件在模块加载时各读一次：断言直接对文本做，测试期间文件不会变。
const tokensCss = readFileSync(fileURLToPath(new URL("./tokens.css", import.meta.url)), "utf8");
const globalsCss = readFileSync(fileURLToPath(new URL("./globals.css", import.meta.url)), "utf8");

/**
 * 把块注释换成等长空格：保住行号，断言失败时打印的行号才能对上源码。
 */
function stripCssComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
}

interface Block {
  selectors: string;
  vars: Map<string, string>;
}

/**
 * 按「选择器 + 一层花括号」切块并收集 `--name: value;`。本文件的块不嵌套，正则够用；
 * 后写的同名声明覆盖先写的，与 CSS 的层叠一致。
 */
function parseBlocks(css: string): Block[] {
  const clean = stripCssComments(css);
  const blocks: Block[] = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (const m of clean.matchAll(re)) {
    const selectors = m[1]!.trim();
    const body = m[2]!;
    const vars = new Map<string, string>();
    const declRe = /--([\w-]+):\s*([^;]+);/g;
    for (const d of body.matchAll(declRe)) {
      vars.set(d[1]!, d[2]!.trim());
    }
    blocks.push({ selectors, vars });
  }
  return blocks;
}

// 按选择器定位三个块；裸 `:root` 那个是存放不随主题变化的 Tier-3 单例的块。
// 定位失败留给第一个用例报错，后面各用例都用可选链兜住。
const blocks = parseBlocks(tokensCss);
const darkBlock = blocks.find((b) => b.selectors.includes("mal-dark"));
const lightBlock = blocks.find((b) => b.selectors.includes("mal-light"));
const invariantBlock = blocks.find((b) => b.selectors.trim() === ":root");

// ── WCAG 亮度与对比度、CIELAB 明度差 ─────────────────────────────────────────────────

/** WCAG 2.x 的 sRGB → 线性分段；0.03928 与 1.055/12.92 都来自该公式。 */
function srgbToLinear(c8: number): number {
  const c = c8 / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

/** WCAG 2.x 的对比度定义；式中的 0.05 是该定义里的固定项。 */
function contrastRatio(a: [number, number, number], b: [number, number, number]): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

// CIELAB L*（D65 白点）：只用于 hover/chip 的 ΔL「层可分辨」检查，
// 不是对比度指标，算的是感知明度差。
function labL([r, g, b]: [number, number, number]): number {
  const rl = srgbToLinear(r);
  const gl = srgbToLinear(g);
  const bl = srgbToLinear(b);
  const y = 0.2126729 * rl + 0.7151522 * gl + 0.072175 * bl; // Y（D65，Yn = 1）
  const fy = y > 0.008856 ? Math.cbrt(y) : (903.3 * y + 16) / 116; // 0.008856 与 903.3 是 CIE 分段常数
  return 116 * fy - 16;
}

/** 只接受空格分隔的三个 0–255 整数；`null` 表示不是三元组形态，由调用方决定怎么报。 */
function parseTriplet(value: string): [number, number, number] | null {
  const m = value.trim().match(/^(\d{1,3})\s+(\d{1,3})\s+(\d{1,3})$/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

// ── Tier-1 槽位集合（规范 §2.1–2.3） ───────────────────────────────────────────────
// 存的是去掉 `mal-` 前缀的裸名。三元组槽位与带 alpha 的槽位分开：前者必须是纯三元组
// （Tailwind 按 `rgb(var(--x) / <alpha-value>)` 消费），accent-soft 与 focus-ring 自带
// alpha，只能查有没有定义。
const TIER1_TRIPLET_SLOTS = [
  "surface",
  "panel",
  "raised",
  "hover",
  "hover-on-panel",
  "chip",
  "border",
  "border-strong",
  "text-heading",
  "text-primary",
  "text-secondary",
  "text-tertiary",
  "text-placeholder",
  "text-disabled",
  "cta-bg",
  "cta-fg",
  "cta-hover",
  "cta-pressed",
  "accent",
  "accent-fg",
];
const TIER1_NON_TRIPLET_SLOTS = ["accent-soft", "focus-ring"];
const TIER1_SLOTS = [...TIER1_TRIPLET_SLOTS, ...TIER1_NON_TRIPLET_SLOTS];

// 必须不随主题变化的 Tier-3 名字（规范 §11.1、§13.1）：状态实色（不含 tokens.css 里登记为
// 分主题例外的 -fg）、destructive-fg（底色与 hover 是登记的分主题例外）、media-*、overlay-lightbox、motion-*，以及数字字号
// text-<n>（没有 `mal-` 前缀，与上面的 Tier-1 `--mal-text-*` 槽位不是一回事）。
const INVARIANT_PATTERNS: RegExp[] = [
  /^mal-status-(?:running|awaiting|success|warning|danger)$/,
  // destructive 底色与 hover 自 2026-10-05（D-041）起登记为分主题例外（Light 深一档保证白字 AA），只有 -fg 保持不变
  /^mal-status-destructive-fg$/,
  /^mal-media-/,
  /^mal-overlay-lightbox$/,
  /^motion-/,
  /^text-\d+$/,
];

describe("theme token guard (docs/design-rules/DESIGN.md §11.4)", () => {
  it("finds the mal-dark and mal-light theme blocks in tokens.css", () => {
    expect(darkBlock, "mal-dark block not found").toBeTruthy();
    expect(lightBlock, "mal-light block not found").toBeTruthy();
  });

  it("defines the full Tier-1 slot set in both themes", () => {
    const missingDark = TIER1_SLOTS.filter((slot) => !darkBlock?.vars.has(`mal-${slot}`));
    const missingLight = TIER1_SLOTS.filter((slot) => !lightBlock?.vars.has(`mal-${slot}`));
    expect(missingDark, `mal-dark missing: ${missingDark.join(", ")}`).toEqual([]);
    expect(missingLight, `mal-light missing: ${missingLight.join(", ")}`).toEqual([]);
  });

  it("stores every Tier-1 triplet slot as a valid 0-255 R G B triplet", () => {
    const bad: string[] = [];
    for (const theme of [
      { name: "mal-dark", block: darkBlock },
      { name: "mal-light", block: lightBlock },
    ]) {
      for (const slot of TIER1_TRIPLET_SLOTS) {
        const raw = theme.block?.vars.get(`mal-${slot}`);
        if (raw === undefined) continue; // 缺槽位由上一个用例报出，这里跳过
        const triplet = parseTriplet(raw);
        if (!triplet || triplet.some((c) => c < 0 || c > 255)) {
          bad.push(`${theme.name} --mal-${slot}: "${raw}"`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it("never lets a theme block override a theme-invariant Tier-3 name", () => {
    const offenders: string[] = [];
    for (const theme of [
      { name: "mal-dark", block: darkBlock },
      { name: "mal-light", block: lightBlock },
    ]) {
      if (!theme.block) continue;
      for (const name of theme.block.vars.keys()) {
        if (INVARIANT_PATTERNS.some((re) => re.test(name))) {
          offenders.push(`${theme.name} --${name}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("keeps the theme-invariant Tier-3 names in the shared :root block", () => {
    expect(invariantBlock, "shared :root block not found").toBeTruthy();
    const sample = [
      "mal-status-running",
      "mal-status-danger",
      "mal-media-letterbox",
      "mal-media-mask-fill",
      "mal-media-annotation",
      "mal-media-grid-line",
      "motion-fast",
      "text-14",
    ];
    for (const name of sample) {
      expect(invariantBlock?.vars.has(name), `:root missing --${name}`).toBe(true);
    }
  });

  it("documents every --mal-media-* token of tokens.css in DESIGN.md §2.5", () => {
    const design = readFileSync(
      fileURLToPath(new URL("../../../../docs/design-rules/DESIGN.md", import.meta.url)),
      "utf8",
    );
    const section = design.slice(design.indexOf("### 2.5 "), design.indexOf("### 2.6 "));
    const mediaTokens = [...(invariantBlock?.vars.keys() ?? [])].filter((name) =>
      name.startsWith("mal-media-"),
    );
    expect(mediaTokens.length).toBeGreaterThan(0);
    for (const name of mediaTokens) {
      expect(section.includes(`\`--${name}\``), `DESIGN.md §2.5 missing --${name}`).toBe(true);
    }
  });

  describe("contrast (WCAG relative luminance)", () => {
    for (const theme of [
      { name: "mal-dark", block: darkBlock },
      { name: "mal-light", block: lightBlock },
    ]) {
      const surface = theme.block ? parseTriplet(theme.block.vars.get("mal-surface") ?? "") : null;
      const panel = theme.block ? parseTriplet(theme.block.vars.get("mal-panel") ?? "") : null;
      const textPrimary = theme.block
        ? parseTriplet(theme.block.vars.get("mal-text-primary") ?? "")
        : null;
      const textSecondary = theme.block
        ? parseTriplet(theme.block.vars.get("mal-text-secondary") ?? "")
        : null;
      const textTertiary = theme.block
        ? parseTriplet(theme.block.vars.get("mal-text-tertiary") ?? "")
        : null;

      it(`${theme.name}: project action, navigation and tool labels retain text contrast`, () => {
        for (const [foreground, background] of [
          ["desk-on-action-rgb", "desk-signal-rgb"],
          ["desk-signal-rgb", "desk-metal-rgb"],
          ["desk-label-rgb", "desk-metal-rgb"],
          ["desk-label-rgb", "desk-hull-rgb"],
        ] as const) {
          const fg = parseTriplet(theme.block?.vars.get(foreground) ?? "");
          const bg = parseTriplet(theme.block?.vars.get(background) ?? "");
          expect(fg && bg, `${foreground} on ${background}`).toBeTruthy();
          if (fg && bg) expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(4.5);
        }
      });

      it(`${theme.name}: text-primary >= 7:1 against surface and panel`, () => {
        expect(surface && textPrimary).toBeTruthy();
        expect(panel && textPrimary).toBeTruthy();
        if (surface && textPrimary)
          expect(contrastRatio(surface, textPrimary)).toBeGreaterThanOrEqual(7);
        if (panel && textPrimary)
          expect(contrastRatio(panel, textPrimary)).toBeGreaterThanOrEqual(7);
      });

      it(`${theme.name}: text-secondary >= 4.5:1 against surface and panel`, () => {
        if (surface && textSecondary)
          expect(contrastRatio(surface, textSecondary)).toBeGreaterThanOrEqual(4.5);
        if (panel && textSecondary)
          expect(contrastRatio(panel, textSecondary)).toBeGreaterThanOrEqual(4.5);
      });

      it(`${theme.name}: text-tertiary >= 4.5:1 against surface and panel`, () => {
        if (surface && textTertiary)
          expect(contrastRatio(surface, textTertiary)).toBeGreaterThanOrEqual(4.5);
        if (panel && textTertiary)
          expect(contrastRatio(panel, textTertiary)).toBeGreaterThanOrEqual(4.5);
      });
    }
  });

  describe("layer distinguishability (CIELAB L* delta)", () => {
    for (const theme of [
      { name: "mal-dark", block: darkBlock },
      { name: "mal-light", block: lightBlock },
    ]) {
      it(`${theme.name}: hover is >= 3% L* away from surface`, () => {
        const surface = theme.block
          ? parseTriplet(theme.block.vars.get("mal-surface") ?? "")
          : null;
        const hover = theme.block ? parseTriplet(theme.block.vars.get("mal-hover") ?? "") : null;
        expect(surface && hover).toBeTruthy();
        if (surface && hover) {
          expect(Math.abs(labL(hover) - labL(surface))).toBeGreaterThanOrEqual(3);
        }
      });

      it(`${theme.name}: chip is >= 4% L* away from panel`, () => {
        const panel = theme.block ? parseTriplet(theme.block.vars.get("mal-panel") ?? "") : null;
        const chip = theme.block ? parseTriplet(theme.block.vars.get("mal-chip") ?? "") : null;
        expect(panel && chip).toBeTruthy();
        if (panel && chip) {
          expect(Math.abs(labL(chip) - labL(panel))).toBeGreaterThanOrEqual(4);
        }
      });
    }
  });

  describe("Tier-2 aliases (globals.css) reference --mal-*", () => {
    // 别名只在 globals.css 声明一次，值必须是指向 tokens.css 的 var(--mal-*)：
    // 写死字面量的话切主题就不会跟着变。--color-zinc-300 是例外——规范没给它
    // Tier-1 槽位，它在 tokens.css 的两个主题块里各有一个字面量。
    const clean = stripCssComments(globalsCss);
    const aliasRe = /--color-(surface|panel|edge|accent|zinc-\d+):\s*([^;]+);/g;
    const aliases: { name: string; value: string }[] = [];
    for (const m of clean.matchAll(aliasRe)) {
      aliases.push({ name: m[1]!, value: m[2]!.trim() });
    }

    it("finds the expected Tier-2 alias declarations", () => {
      const names = new Set(aliases.map((a) => a.name));
      for (const expected of ["surface", "panel", "edge", "accent", "zinc-100", "zinc-400"]) {
        expect(names.has(expected), `--color-${expected} not found in globals.css`).toBe(true);
      }
    });

    it("every alias except --color-zinc-300 (literal, defined in tokens.css) resolves via var(--mal-*)", () => {
      const offenders = aliases
        .filter((a) => a.name !== "zinc-300")
        .filter((a) => !a.value.startsWith("var(--mal-"))
        .map((a) => `--color-${a.name}: ${a.value}`);
      expect(offenders).toEqual([]);
    });
  });
});
