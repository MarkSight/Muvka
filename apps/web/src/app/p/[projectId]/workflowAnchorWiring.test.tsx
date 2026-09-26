/**
 * 工作流锚点接线的 tripwire：小说/剧本/制作三处都要报告当前对象。
 *
 * 为什么读源码而不是渲染：锚点是「页面把 objectKind + setAnchor 接上了没有」的结构
 * 事实，渲染三个页面要备齐各自的查询与 SSE。
 * 守护的契约：三个页面都调 `useWorkflowAnchor` 的 `setAnchor`，并各自上报正确的
 * `objectKind`（chapter / script_episode / storyboard）；制作页的模式选择与批量展开
 * 仍属偏好与 UI 边界，待办走 `workflow/todo`。
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("workflow anchor wiring", () => {
  it("writes stable anchors from novel, script, and production objects", () => {
    const novel = read("./novel/page.tsx");
    const script = read("./script/page.tsx");
    const production = read("./production/page.tsx");
    for (const source of [novel, script, production]) {
      expect(source).toContain("useWorkflowAnchor");
      expect(source).toContain("setAnchor");
    }
    expect(novel).toContain('objectKind: "chapter"');
    expect(script).toContain('objectKind: "script_episode"');
    expect(production).toContain('objectKind: "storyboard"');
  });

  it("keeps the production mode and batched actions as preference/UI boundaries", () => {
    const production = read("./production/page.tsx");
    expect(production).toContain("<TrackModeSelector");
    expect(production).toContain("useBatchedExpand");
    expect(production).toContain("workflow/todo");
  });
});
