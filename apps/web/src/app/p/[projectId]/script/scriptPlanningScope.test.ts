/**
 * 剧本页的面板归属：片段规划表（`clip_plan`）只属于买量（`game_promo`）的整页流程。
 *
 * 为什么用源码断言：要守的是「哪个场景渲染哪块面板」的 JSX 分支形状，运行时测试要 mock 整页依赖
 * （标签、广告面板、工作流锚点、i18n、react-query）才能看到它；扫源码能直接锁住分支顺序。
 * 回归：提交 dbba351a 曾在 `WorkspaceTabs` 之后无条件追加 `<PromoPlanningFlow clipPlanOnly />`，
 * 于是漫剧（及其他非买量场景）的剧本页底部多出一张没有下游消费的片段计划表。
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const source = readFileSync(fileURLToPath(new URL("./page.tsx", import.meta.url)), "utf8");

describe("script page planning scope", () => {
  it("只在 game_promo 分支渲染片段规划表，标签体系之后不再追加", () => {
    const usages = source.match(/<PromoPlanningFlow/g) ?? [];
    expect(usages).toHaveLength(1);

    const promoBranch = source.indexOf("if (isGamePromo)");
    const usage = source.indexOf("<PromoPlanningFlow");
    const tabs = source.indexOf("<WorkspaceTabs");
    expect(promoBranch).toBeGreaterThan(-1);
    expect(usage).toBeGreaterThan(promoBranch);
    expect(usage).toBeLessThan(tabs);
  });

  it("不再保留只渲染片段计划段的窄视图开关", () => {
    expect(source).not.toContain("clipPlanOnly");
  });

  it("分集正文只有一个编辑面板实例，由路由局部布局适配宽窄屏", () => {
    expect(source.match(/<EpisodeScriptsPanel\b/g)).toHaveLength(1);
    expect(source).toMatch(/<section className="script-episode-desk"[^>]+>\s*<EpisodeScriptsPanel/);
    expect(source).toContain('import "./scriptWorkbench.css"');
    const css = readFileSync(
      fileURLToPath(new URL("./scriptWorkbench.css", import.meta.url)),
      "utf8",
    );
    expect(source.indexOf("<EpisodeScriptsPanel")).toBeLessThan(source.indexOf("<WorkspaceTabs"));
    expect(css).toMatch(/\.script-writing-surface\s*\{[^}]*grid-template-columns: minmax\(0, 1fr\)/);
    expect(css).toMatch(/\.script-episode-picker\s*\{[^}]*flex-wrap: wrap/);
  });
});
