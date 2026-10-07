/**
 * 项目 layout 工作流挂载的 tripwire：加了引导与命令面板，但场景入口路由不变。
 *
 * 为什么读源码而不是渲染：layout 挂着 SSE、任务通知与文档徽标一串客户端订阅，
 * 渲染它要备齐整套 provider；这里断言的是「挂了哪些组件、快捷键支持哪两种修饰键」。
 * 守护的契约：`WorkspaceSupport` 与 `CommandPalette` 都挂上，场景入口仍走
 * `scenario.entryStageId`；命令键同时支持 Meta 与 Ctrl，侧栏两个入口分别控制
 * 命令面板与待办面板的开合。
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("./layout.tsx", import.meta.url), "utf8");

describe("project layout workflow mounting", () => {
  it("mounts workflow guidance without replacing scenario entry routing", () => {
    expect(source).toContain("<WorkspaceSupport");
    expect(source).toContain("<CommandPalette");
    expect(source).toContain("scenario.entryStageId");
  });

  it("supports both command-key variants and visible sidebar triggers", () => {
    expect(source).toContain("event.metaKey || event.ctrlKey");
    expect(source).toContain("setPaletteOpen(true)");
    expect(source).toContain("setTodoOpen((open) => !open)");
  });

  it("filters admin-only stages out of the navigation by role", () => {
    // 导航项按身份过滤：管理员专属阶段（「技能」）对普通用户不渲染。
    expect(source).toContain("isStageVisibleTo");
    expect(source).toContain("useCurrentUser");
    expect(source).toContain('me.data?.user?.role === "admin"');
  });
});
