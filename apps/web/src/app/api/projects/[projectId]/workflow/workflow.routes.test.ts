/**
 * 工作流三个路由（session/todo/search）的源码 tripwire：只读 `route.ts` 文本做字符串断言。
 *
 * 为什么用源码断言：三者都是薄适配层，行为由 `lib/server/workflowGuide.ts` 的单元测试覆盖；运行时
 * 跑一遍要真库与项目夹具，而这里只是防「适配层被顺手改造」——换了 owner、绕开项目守卫、或者又造一份
 * 存储。文本断言最省事，也不随业务数据变化而波动。
 * 守护的契约（来源 docs/designs/2026-08-12-工作流引导与续接定位.md 的「函数与 API 契约」）：
 *   1. session 的 GET/PUT 仍走 `requireProject(projectId)`，读写仍归 `readWorkflowSession` 与
 *      `writeWorkflowSession`，局部更新仍用 `WorkflowSessionSchema.partial()`；
 *   2. todo 仍调 `computeWorkflowTodo` 并读取 `session.trackModeByEpisode`；search 仍调
 *      `searchWorkflowObjects`，query 仍取自 `searchParams.get("q")`；
 *   3. 搜索是既有 LIKE 查询的组合，不新建倒排或全文索引表——所以断言 search 源码里没有建表语句。
 * 对被扫描文件的限制：三个 `route.ts` 的注释里不得删掉上述符号文本，也不要写进建表语句字样。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** 读取同目录下某个 `route.ts` 的源码文本。 */
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("workflow API route contracts", () => {
  it("keeps session GET/PUT on the existing project guard and settings owner", () => {
    const source = read("./session/route.ts");
    expect(source).toContain("requireProject(projectId)");
    expect(source).toContain("readWorkflowSession");
    expect(source).toContain("writeWorkflowSession");
    expect(source).toContain("WorkflowSessionSchema.partial()");
  });

  it("exposes deterministic todo and search adapters without introducing new storage", () => {
    const todo = read("./todo/route.ts");
    const search = read("./search/route.ts");
    expect(todo).toContain("computeWorkflowTodo");
    expect(todo).toContain("session.trackModeByEpisode");
    expect(search).toContain("searchWorkflowObjects");
    expect(search).toContain('searchParams.get("q")');
    expect(search).not.toContain("CREATE TABLE");
  });
});
