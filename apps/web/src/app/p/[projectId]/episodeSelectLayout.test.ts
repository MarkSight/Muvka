/**
 * 分集选择器布局的 tripwire：宽度归 `EpisodeSelect` 组件所有，页面不得再手写。
 *
 * 为什么读源码而不是渲染：这类「哪一层该持有样式」的约束要同时覆盖多个调用点，
 * 源码文本断言能一眼定位是组件还是页面在写宽度；渲染三个页面代价大得多。
 * 守护的契约：`EpisodeSelect` 自带弹性宽度（`min-w-56 max-w-96 flex-1`）；制作页与
 * 画布页只负责把 `<EpisodeSelect>` 放进去，不得再写 `w-[32rem]`、`max-w-44` 或
 * `overflow-x-auto` 这类固定宽/裁切，头部行整体换行（2026-09-05 治理）。
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("episode selectors", () => {
  const component = () =>
    readFileSync(
      fileURLToPath(new URL("../../../components/EpisodeSelect.tsx", import.meta.url)),
      "utf8",
    );
  const production = () =>
    readFileSync(fileURLToPath(new URL("./production/page.tsx", import.meta.url)), "utf8");
  const canvas = () =>
    readFileSync(fileURLToPath(new URL("./canvas/page.tsx", import.meta.url)), "utf8");

  it("keeps select width owned by EpisodeSelect with an adaptive default", () => {
    // Owner: the component, not the call sites. 2026-09-05 治理:页面各自手写
    // w-[32rem] 固定宽挤压同排控件(TrackModeSelector)导致换行,收归组件统一弹性宽。
    expect(component()).toContain("min-w-56 max-w-96 flex-1");
  });

  it("gives production and canvas episode selects enough width for names", () => {
    // 页面不得再手写宽度(历史 tripwire 锁过的 w-[32rem]/max-w-44 均已废弃)。
    for (const source of [production(), canvas()]) {
      expect(source).not.toContain("w-[32rem]");
      expect(source).not.toContain("max-w-44");
      expect(source).toContain("<EpisodeSelect");
    }
  });

  it("keeps header rows wrapping instead of clipping, with non-wrapping controls", () => {
    for (const source of [production(), canvas()]) {
      expect(source).toContain("flex flex-wrap items-center gap-x-3 gap-y-2");
    }
  });

  it("splits the production header into a tab row and an episode/mode row (F-019)", () => {
    const source = production();
    const toolbarStart = source.indexOf("<PageToolbar");
    const toolbarEnd = source.indexOf("/>", source.indexOf("tabs={", toolbarStart));
    const toolbar = source.slice(toolbarStart, toolbarEnd);
    // 页签行：不折行、不收缩，窄时横向滚动；集数下拉与模式选择不再塞进工具栏同一行。
    expect(toolbar).toContain("overflow-x-auto");
    expect(toolbar).toContain("shrink-0 whitespace-nowrap");
    expect(toolbar).not.toContain("<EpisodeSelect");
    expect(toolbar).not.toContain("<TrackModeSelector");
    const row = source.indexOf('data-testid="production-episode-row"');
    expect(row).toBeGreaterThan(toolbarEnd);
    expect(source.indexOf("<EpisodeSelect", row)).toBeGreaterThan(row);
    const trackMode = source.indexOf("<TrackModeSelector", row);
    const modelSelector = source.indexOf('data-testid="production-model-selector"', row);
    expect(trackMode).toBeGreaterThan(row);
    expect(modelSelector).toBeGreaterThan(trackMode);
  });
});
