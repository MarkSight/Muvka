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
    expect(production()).not.toContain("overflow-x-auto");
  });
});
