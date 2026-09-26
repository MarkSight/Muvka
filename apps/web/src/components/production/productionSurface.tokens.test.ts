import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * T-E04-F04-013 视觉一致性验收：制作 / 交付 / 宣发 batches.
 *
 * These are source-level contract tests over the migration's own owner files.
 * They lock the two things the task block names explicitly:
 *
 *  1. §7.3 F1 — the storyboard table thumbnail is the 72px square comparison
 *     viewport with `contain` + letterbox and an 8px inner radius, and the page
 *     never wraps a preview in its own `aspect-ratio` box (2026-09-22 契约).
 *  2. §2.4 / D-006 — the continuity panel's gate / stale / carrier states resolve
 *     to registered `-soft` / `-fg` / `-border` status triples, and no raw
 *     Tailwind palette class survives anywhere in the owner surface.
 *
 * They are deliberately source assertions (not DOM snapshots): the migration is
 * className-only, so the guard that the old palette is *gone* has to read the
 * source, exactly like `designSystemDiscipline.test.ts` does.
 */

const read = (relative: string) =>
  readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");

const PRODUCTION_PAGE = read("../../app/p/[projectId]/production/page.tsx");
const DELIVERY_PAGE = read("../../app/p/[projectId]/delivery/page.tsx");
const PROMO_BATCH_PAGE = read("../../app/p/[projectId]/promo_batch/page.tsx");
const PRESENTATION = read("./visualContinuityPresentation.ts");
const PANEL = read("./VisualContinuityPanel.tsx");

/**
 * Raw Tailwind palette classes and arbitrary colour literals that §2.7 bans.
 * Mirrors the `raw-palette` / `raw-color-literal` rules of the discipline guard.
 */
const RAW_PALETTE =
  /(?:bg|text|border|ring|fill|stroke|from|via|to|outline|divide|placeholder|accent|caret|decoration|shadow)-(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|neutral|stone)-\d/;

const OWNER_FILES: Array<[string, string]> = [
  ["production/page.tsx", PRODUCTION_PAGE],
  ["delivery/page.tsx", DELIVERY_PAGE],
  ["promo_batch/page.tsx", PROMO_BATCH_PAGE],
  ["visualContinuityPresentation.ts", PRESENTATION],
  ["VisualContinuityPanel.tsx", PANEL],
];

describe("制作 / 交付 / 宣发 surface 的视觉契约（T-E04-F04-013）", () => {
  describe("§7.3 F1 对比格：分镜表缩略图", () => {
    it("分镜表缩略图使用 F1 档：72px 方形 + contain + letterbox + 8px 内圆角", () => {
      // The storyboard cell is the F1 tier: a 1:1 viewport at 72px (4.5rem),
      // `compact` frame (8px inner radius + reduced overlay), and MediaPreview's
      // own `contain` default so different real ratios letterbox instead of crop.
      const start = PRODUCTION_PAGE.indexOf('viewport="square"');
      expect(start).toBeGreaterThan(-1);
      // Walk back to the opening tag that owns this viewport prop.
      const cell = PRODUCTION_PAGE.slice(
        PRODUCTION_PAGE.lastIndexOf("<MediaPreview", start),
        start + 900,
      );
      expect(cell).toContain('viewport="square"');
      expect(cell).toContain('frame="compact"');
      expect(cell).toContain('className="w-[4.5rem]"');
      // F1 must never crop: no `fit="cover"` on the comparison cell.
      expect(cell).not.toContain('fit="cover"');
    });

    it("MediaPreview 是唯一画框 owner：页面不渲染裸 <video>/<img> 预览", () => {
      // 2026-09-22 契约: 页面不得在外层再套 aspect-ratio，也不自己挂媒体元素。
      expect(DELIVERY_PAGE).not.toMatch(/<video\b/);
      expect(DELIVERY_PAGE).not.toContain("aspect-video w-full");
      // The delivery preview is the F3 stage tier.
      expect(DELIVERY_PAGE).toContain('frame="stage"');
      expect(DELIVERY_PAGE).toContain("<MediaPreview");
    });
  });

  describe("§2.4 / D-006 状态五态 token", () => {
    it("gate / stale / carrier 三张状态表只用登记 status token，无原色", () => {
      const tables = [
        PRESENTATION.slice(PRESENTATION.indexOf("GATE_CHIP_CLASS")),
        PRESENTATION.slice(PRESENTATION.indexOf("STALE_CHIP_CLASS")),
        PRESENTATION.slice(PRESENTATION.indexOf("CARRIER_CHIP_CLASS")),
      ];
      for (const table of tables) {
        const body = table.slice(0, table.indexOf("};"));
        expect(body).not.toMatch(RAW_PALETTE);
        expect(body).not.toMatch(/#[0-9a-fA-F]{3,6}/);
      }
    });

    it("pass 用 success 三元组，fail 用 danger 三元组，unverified 用 awaiting", () => {
      const gate = PRESENTATION.slice(
        PRESENTATION.indexOf("GATE_CHIP_CLASS"),
        PRESENTATION.indexOf("};", PRESENTATION.indexOf("GATE_CHIP_CLASS")),
      );
      expect(gate).toMatch(/pass:\s*"[^"]*status-success-fg/);
      expect(gate).toMatch(/pass:\s*"[^"]*status-success-soft/);
      expect(gate).toMatch(/pass:\s*"[^"]*status-success-border/);
      expect(gate).toMatch(/fail:\s*"[^"]*status-danger-fg/);
      expect(gate).toMatch(/fail:\s*"[^"]*status-danger-soft/);
      expect(gate).toMatch(/legacy_unverifiable:\s*"[^"]*status-awaiting-fg/);

      const carrier = PRESENTATION.slice(
        PRESENTATION.indexOf("CARRIER_CHIP_CLASS"),
        PRESENTATION.indexOf("};", PRESENTATION.indexOf("CARRIER_CHIP_CLASS")),
      );
      expect(carrier).toMatch(/keyframe_discharge_unverified:\s*"[^"]*status-awaiting-fg/);
      expect(carrier).toMatch(/not_carried:\s*"[^"]*status-danger-fg/);
    });

    it("连续性面板的批注用 danger/awaiting token，替换按钮用 .btn-danger", () => {
      // §2.4 危险操作 / 待确认 语义分别落到 danger 与 awaiting。
      expect(PANEL).toContain("btn btn-danger btn-xs");
      expect(PANEL).not.toMatch(/bg-red-600/);
      expect(PANEL).toMatch(/text-status-danger-fg/);
      expect(PANEL).toMatch(/text-status-awaiting-fg/);
      expect(PANEL).toMatch(/text-status-warning-fg/);
    });
  });

  describe("§2.7 / §3.2 / §3.3 / §5.1 owner 范围内无存量违规", () => {
    it.each(OWNER_FILES)("%s 无 Tailwind 原色类与裸颜色字面量", (_name, source) => {
      expect(source).not.toMatch(RAW_PALETTE);
      // Allow the `--mal-*` CSS custom properties the spec mandates.
      expect(source.match(/#[0-9a-fA-F]{6}\b/g) ?? []).toEqual([]);
      expect(source).not.toMatch(/rgba?\(\s*\d/);
    });

    it.each(OWNER_FILES)("%s 无任意值字号、无非法圆角档", (_name, source) => {
      expect(source).not.toMatch(/text-\[\d/);
      expect(source).not.toMatch(/rounded(-sm|-md|-2xl|-3xl)?["\s]/);
      expect(source).not.toMatch(/rounded-\[/);
    });

    it.each(OWNER_FILES)("%s 无禁用字重与未登记阴影", (_name, source) => {
      expect(source).not.toMatch(/font-(bold|extrabold|black|light|thin|extralight)\b/);
      expect(source).not.toMatch(/shadow-(sm|md|lg|xl|2xl|inner)\b/);
    });

    it("交付与宣发统计数值带 tabular-nums（§3.1/§3.3）", () => {
      // 关键数值允许 600，但必须同时是 tabular-nums，避免数字跳动。
      const promoStat = PROMO_BATCH_PAGE.match(
        /font-semibold[^"]*tabular-nums|tabular-nums[^"]*font-semibold/,
      );
      expect(promoStat).not.toBeNull();
      expect(DELIVERY_PAGE).toMatch(/tabular-nums/);
    });
  });
});
