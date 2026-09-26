/**
 * 项目页各阶段渐进加载的 tripwire：该加载的挡位只在内容区出现，缓存到期时间与
 * 轮询口径全仓一致。
 *
 * 为什么读源码而不是渲染：这里要同时核对七八个页面与组件的加载姿势（有没有
 * `loading.tsx` 兜底、Query 的 staleTime/refetchOnMount 写在哪、轮询 query key 是
 * 哪一个），逐个渲染代价过高；这些是结构事实，源码文本断言更直接。
 * 守护的契约：不得有项目级统一 fallback；工作区/剧本/任务表/Agent 历史都用共享
 * `LoadingPanel`；`AppProviders` 保持长 staleTime + 默认 `refetchOnMount`；任务轮询
 * 归 `ConnectionStatusLight` 的 `["tasks", projectId ?? null]`，页面里不得再出现
 * `["active-tasks", ...]`；路由预热走延迟后台批处理。
 */

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const projectLoadingPath = fileURLToPath(new URL("./loading.tsx", import.meta.url));
const workspaceTabsSource = readFileSync(
  fileURLToPath(new URL("../../../components/WorkspaceTabs.tsx", import.meta.url)),
  "utf8",
);
const episodeScriptsSource = readFileSync(
  fileURLToPath(new URL("../../../components/EpisodeScriptsPanel.tsx", import.meta.url)),
  "utf8",
);
const appProvidersSource = readFileSync(
  fileURLToPath(new URL("../../../components/AppProviders.tsx", import.meta.url)),
  "utf8",
);
const projectLayoutSource = readFileSync(
  fileURLToPath(new URL("./layout.tsx", import.meta.url)),
  "utf8",
);
// 任务轮询 query 已移进共享的 ConnectionStatusLight（2026-09-13，首页顶栏也复用它）：
// query key 与过期口径不变，只是不再内联在本页 layout 里。
const connectionStatusLightSource = readFileSync(
  fileURLToPath(new URL("../../../components/ConnectionStatusLight.tsx", import.meta.url)),
  "utf8",
);
const tasksPageSource = readFileSync(
  fileURLToPath(new URL("./tasks/page.tsx", import.meta.url)),
  "utf8",
);
const agentConversationSource = readFileSync(
  fileURLToPath(new URL("../../../components/agent/AgentConversation.tsx", import.meta.url)),
  "utf8",
);
const novelPageSource = readFileSync(
  fileURLToPath(new URL("./novel/page.tsx", import.meta.url)),
  "utf8",
);
const assetsPageSource = readFileSync(
  fileURLToPath(new URL("./assets/page.tsx", import.meta.url)),
  "utf8",
);
const canvasSource = readFileSync(
  fileURLToPath(new URL("../../../components/canvas/InfiniteCanvas.tsx", import.meta.url)),
  "utf8",
);

describe("project stage progressive loading", () => {
  it("does not use one project-level fallback for every stage transition", () => {
    expect(existsSync(projectLoadingPath)).toBe(false);
  });

  it("keeps script page controls visible while workspace and episode content load", () => {
    expect(workspaceTabsSource).toContain("workspace.isLoading");
    expect(episodeScriptsSource).toContain("episodes.isLoading");
    expect(episodeScriptsSource).toContain("selected.isLoading");
    expect(workspaceTabsSource).toContain(
      'import { LoadingPanel } from "@/components/StageLoadingShell"',
    );
    expect(episodeScriptsSource).toContain(
      'import { LoadingPanel } from "@/components/StageLoadingShell"',
    );
  });

  it("reuses cached data when switching back to an already opened stage", () => {
    // 长 staleTime 让已加载页面保持「新鲜」，切回已打开阶段直接吃缓存、没有加载闪烁。
    expect(appProvidersSource).toContain("staleTime: 5 * 60_000");
    // refetchOnMount 故意保持默认值 true：配合上面的 staleTime，挂载时新鲜的页面
    // 走缓存，而在卸载期间被失效的查询会在舞台重新打开的那一刻重新取数。
    expect(appProvidersSource).toContain("refetchOnMount: true");
    expect(appProvidersSource).not.toContain("refetchOnMount: false");
    expect(connectionStatusLightSource).toContain("queryKey: tasksQueryKey(projectId)");
    expect(connectionStatusLightSource).toContain('from "@/lib/client/taskQueueStore"');
    expect(projectLayoutSource).not.toContain('queryKey: ["active-tasks", projectId]');
    expect(connectionStatusLightSource).not.toContain('queryKey: ["active-tasks"');
  });

  it("keeps the tasks table shell visible while task rows load", () => {
    expect(tasksPageSource).toContain(
      'import { LoadingPanel } from "@/components/StageLoadingShell"',
    );
    expect(tasksPageSource).toContain("<LoadingPanel label={t.loading}");
    expect(tasksPageSource).toContain("colSpan={7}");
  });

  it("uses the shared loading panel for agent history startup", () => {
    expect(agentConversationSource).toContain(
      'import { LoadingPanel } from "@/components/StageLoadingShell"',
    );
    expect(agentConversationSource).toContain("<LoadingPanel label={t.loading}");
    expect(agentConversationSource).not.toContain("Loading conversation");
  });

  it("keeps route compilation warmup in a delayed background batch", () => {
    expect(projectLayoutSource).toContain("const apiTargets");
    expect(projectLayoutSource).toContain("const routeTargets");
    expect(projectLayoutSource).toContain("6_000");
  });

  it("uses lightweight warmup and active-only polling for generated content", () => {
    const warmupSource = readFileSync(
      fileURLToPath(new URL("../../../lib/client/projectWarmup.ts", import.meta.url)),
      "utf8",
    );
    expect(projectLayoutSource).toContain("projectWarmupTargets");
    expect(warmupSource).toContain("view=summary");
    expect(warmupSource).toContain('cacheRole: "summary"');
    expect(assetsPageSource).toContain("activeOnlyQueryRefetchInterval");
    expect(canvasSource).toContain("activeOnlyQueryRefetchInterval");
    expect(novelPageSource).toContain("/chapters?view=summary");
    expect(novelPageSource).toContain("ChapterContent");
  });
});
