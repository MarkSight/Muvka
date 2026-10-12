import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * 制作 / 交付 / 宣发三块 surface 的视觉契约（T-E04-F04-013，
 * `docs/design-rules/DESIGN.md` §2.4 / §2.7 / §3.1～§3.3 / §5.1 / §7.3）。
 *
 * 为什么用源码文本断言而不是 DOM 快照：本次迁移只改 className，要守的恰是「旧原色已经消失」
 * 这类纯样式事实（与 `designSystemDiscipline.test.ts` 同一路数），扫源码比渲染更能覆盖三个页面
 * 加两张 owner 文件的全部类名。
 * 守护的两组契约（对应任务块点名的两条）：
 *   1. §7.3 F1：分镜表缩略图是 72px 方形对比格——`contain` + letterbox、内圆角 8，页面不在外层
 *      再套 `aspect-ratio`（2026-09-22 媒体预览布局契约）。
 *   2. §2.4 / D-006：连续性面板的 gate / stale / carrier 三张状态表只用登记的 `-soft` / `-fg` /
 *      `-border` 三元组，owner 范围内没有原色类与裸颜色字面量。
 * 来源：`docs/design-rules/DESIGN.md`、`docs/designs/2026-09-22-media-preview-layout-contract.md`；
 * token 单一来源 `apps/web/src/app/tokens.css`。
 * 对被扫描文件注释的限制：这些断言按源码全文（含注释）匹配，注释里不得出现 Tailwind 原色类、
 * 6 位 hex 或 `rgb(`/`rgba(` 数字字面量、`text-[<数字>` 任意值字号、后跟空白或引号的裸
 * `rounded`、禁用字重与未登记阴影。
 */

/** 按相对本文件的路径读源码；下面几张 owner 表在模块加载时只读一次，断言按整份文本匹配。 */
const read = (relative: string) =>
  readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");

const PRODUCTION_PAGE = read("../../app/p/[projectId]/production/page.tsx");
const DELIVERY_PAGE = read("../../app/p/[projectId]/delivery/page.tsx");
const ASSEMBLY_CELL = read("../delivery/AssemblyCell.tsx");
const SERIES_PANEL = read("../delivery/SeriesCompilationPanel.tsx");
const PROMO_BATCH_PAGE = read("../../app/p/[projectId]/promo_batch/page.tsx");
const PRESENTATION = read("./visualContinuityPresentation.ts");
const PANEL = read("./VisualContinuityPanel.tsx");

/**
 * §2.7 禁止的 Tailwind 原色类与任意值颜色字面量，与守卫的 `raw-palette` / `raw-color-literal`
 * 两条规则同口径。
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
      // 分镜格是 F1 档：1:1 视口、72px（4.5rem）、`compact` 画框（内圆角 8 + 精简叠加层），
      // 并用 MediaPreview 自带的 `contain` 默认值，真实比例不同时留边而不是裁切。
      const start = PRODUCTION_PAGE.indexOf('viewport="square"');
      expect(start).toBeGreaterThan(-1);
      // 往回走到拥有这个 viewport prop 的开始标签。
      const cell = PRODUCTION_PAGE.slice(
        PRODUCTION_PAGE.lastIndexOf("<MediaPreview", start),
        start + 900,
      );
      expect(cell).toContain('viewport="square"');
      expect(cell).toContain('frame="compact"');
      expect(cell).toContain('className="w-[4.5rem]"');
      // F1 不裁切：对比格上不得出现 `fit="cover"`。
      expect(cell).not.toContain('fit="cover"');
    });

    it("MediaPreview 是唯一画框 owner：页面不渲染裸 <video>/<img> 预览", () => {
      // 2026-09-22 契约：页面不得在外层再套 aspect-ratio，也不自己挂媒体元素。
      expect(DELIVERY_PAGE).not.toMatch(/<video\b/);
      expect(DELIVERY_PAGE).not.toContain("aspect-video w-full");
      // 交付预览是 F3 舞台档；预览在装配格与合集面板里（页面本身不再渲染预览）。
      for (const source of [ASSEMBLY_CELL, SERIES_PANEL]) {
        expect(source).not.toMatch(/<video\b/);
        expect(source).toContain('frame="stage"');
        expect(source).toContain("<MediaPreview");
      }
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

    it("连续性面板的批注用 danger/awaiting token，替换按钮是 secondary 而非 .btn-danger", () => {
      // §2.4 危险操作 / 待确认 语义分别落到 danger 与 awaiting；D-033 状态色不用于按钮。
      expect(PANEL).not.toMatch(/className="[^"]*btn-danger/);
      expect(PANEL).toContain("btn btn-secondary btn-xs");
      expect(PANEL).not.toMatch(/bg-red-600/);
      expect(PANEL).toMatch(/text-status-danger-fg/);
      expect(PANEL).toMatch(/text-status-awaiting-fg/);
      expect(PANEL).toMatch(/text-status-warning-fg/);
    });
  });

  describe("§2.7 / §3.2 / §3.3 / §5.1 owner 范围内无存量违规", () => {
    it.each(OWNER_FILES)("%s 无 Tailwind 原色类与裸颜色字面量", (_name, source) => {
      expect(source).not.toMatch(RAW_PALETTE);
      // 允许规范要求的 `--mal-*` CSS 自定义属性。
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
