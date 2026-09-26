/**
 * owner 收敛 tripwire（D-016，F-003/F-006/F-008）。
 *
 * 「身份与项目摘要各自只有一个客户端 owner」只有在没有第二个消费方自己声明 cache key 时才成立。
 * 一旦某个页面重新内联 `queryKey: ["me"]` / `queryKey: ["projects"]`，或不再消费 owner，
 * 这些源码断言立刻失败——F-003/F-006/F-008 那笔债就是这么冒出来的。
 *
 * 为什么用源码断言而不是运行时断言：守的是「某个文件里不存在第二份 key 声明」这类否定事实，
 * 把页面渲染出来也观察不到；源码断言能直接点名是哪个文件退化了。
 */

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const WEB_ROOT = join(__dirname, "../..");

function read(relativePath: string): string {
  return readFileSync(join(WEB_ROOT, relativePath), "utf8");
}

/** 必须通过共享 owner 读取身份/项目数据的文件清单。 */
const IDENTITY_CONSUMERS = [
  "app/projects/page.tsx",
  "components/AdminPreview.tsx",
  "components/settings/UsageSection.tsx",
  "components/settings/SettingsModal.tsx",
];

const PROJECT_SUMMARIES_CONSUMERS = ["app/projects/page.tsx", "app/p/[projectId]/assets/page.tsx"];

/** `["tasks", …]` 查询 key 的唯一 owner（INV-1）；tripwire 扫描时豁免 owner 自身与测试文件。 */
const TASK_KEY_OWNER = "lib/client/taskQueueStore.ts";

/** 递归收集 WEB_ROOT 下的源码文件（排除 `*.test.*`），返回绝对路径。 */
function collectSourceFiles(dir: string = WEB_ROOT): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return collectSourceFiles(full);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name) ? [full] : [];
  });
}

describe("identity has a single client owner (F-003/F-006)", () => {
  it.each(IDENTITY_CONSUMERS)("%s consumes lib/client/currentUser", (file) => {
    const source = read(file);
    expect(source).toContain("@/lib/client/currentUser");
  });

  it.each(IDENTITY_CONSUMERS)('%s declares no inline ["me"] query', (file) => {
    expect(read(file)).not.toMatch(/queryKey:\s*\[\s*["']me["']\s*\]/);
  });

  it("keeps the ['me'] key inside the owner module", () => {
    const owner = read("lib/client/currentUser.ts");
    expect(owner).toMatch(/queryKey:\s*\[\s*["']me["']\s*\]/);
    expect(owner).toContain("export function currentUserQueryOptions");
    expect(owner).toContain("export function useCurrentUser");
  });
});

describe("project summaries have a single client owner (F-008)", () => {
  it.each(PROJECT_SUMMARIES_CONSUMERS)("%s consumes lib/client/projects", (file) => {
    const source = read(file);
    expect(source).toContain("@/lib/client/projects");
    expect(source).toContain("projectSummariesQueryOptions");
  });

  it.each(PROJECT_SUMMARIES_CONSUMERS)('%s declares no inline ["projects"] query', (file) => {
    expect(read(file)).not.toMatch(/queryKey:\s*\[\s*["']projects["']\s*\]/);
  });

  it("invalidates the list through the owner, never a hand-written key", () => {
    const page = read("app/projects/page.tsx");
    expect(page).toContain("invalidateProjectSummaries(queryClient)");
    expect(page).not.toContain('invalidateQueries({ queryKey: ["projects"] })');
  });

  it("keeps the ['projects'] key inside the owner module", () => {
    const owner = read("lib/client/projects.ts");
    expect(owner).toContain('export const projectSummariesKey = ["projects"] as const');
  });
});

describe("task queue keys have a single client owner (INV-1)", () => {
  it("keeps the ['tasks'] key inside the owner module", () => {
    const owner = read(TASK_KEY_OWNER);
    expect(owner).toMatch(/export function tasksQueryKey/);
    // owner 自己也只在这一处声明 key 字面量；`?? null` 归一保留了无项目场景的停车位键。
    expect(owner).toMatch(/return \["tasks", projectId \?\? null\];/);
  });

  it("finds no hand-written ['tasks'] query keys outside the owner and tests", () => {
    const ownerPath = join(WEB_ROOT, TASK_KEY_OWNER);
    const offenders = collectSourceFiles()
      .filter((file) => file !== ownerPath)
      .filter((file) => /queryKey:\s*\[\s*["']tasks["']/.test(readFileSync(file, "utf8")));
    expect(offenders).toEqual([]);
  });
});

describe("projects page is the intent consumer (F-010)", () => {
  it("parses the shared intent instead of hand-rolling URLSearchParams", () => {
    const page = read("app/projects/page.tsx");
    expect(page).toContain("parseProjectListIntent");
    expect(page).toContain('data-testid="projects-search"');
  });

  it("keeps href generation in the owner module only", () => {
    expect(read("app/projects/page.tsx")).not.toContain('"/projects?');
  });
});
