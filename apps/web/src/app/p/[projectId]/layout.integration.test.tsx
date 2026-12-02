/**
 * 项目页布局队列接线的 tripwire：只加一个队列部件，不新开事件通道。
 *
 * 为什么读源码而不是渲染：项目 layout 里挂着 SSE、任务通知和文档徽标等一串客户端
 * 订阅，渲染它要备齐整套 provider；这里要证明的是「接线存在且没有第二条 EventSource」
 * 这类结构事实，源码文本断言足够且更稳。
 * 守护的契约：layout 保留原有变更订阅者并新增队列部件，任务页的 query key 与
 * 失败子集批处理动作不变；第 3 条断言锁「队列接线 owner 里不得出现第二条
 * `new EventSource`」——实时通道只允许一条，重复订阅会让任务状态翻倍刷新。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const source = readFileSync(join(__dirname, "layout.tsx"), "utf8");
const support = readFileSync(
  join(__dirname, "../../../components/workflow/WorkspaceSupport.tsx"),
  "utf8",
);
const tasksPage = readFileSync(join(__dirname, "tasks", "page.tsx"), "utf8");

describe("project queue integration wiring", () => {
  it("keeps the existing change subscriber and adds one queue widget", () => {
    expect(source).toContain("<ProjectChangeSubscriber projectId={params.projectId} />");
    expect(source).toContain("<WorkspaceSupport");
    expect(support).toContain("<GlobalQueueWidget projectId={projectId} embedded />");
    expect(support).toContain("<ResumeRecapBanner projectId={projectId} />");
    expect(source).toContain("useSystemNotifications(params.projectId)");
    expect(source).toContain("useDocumentBadge(params.projectId)");
  });

  it("keeps tasks page query key and adds the failed-subset action", () => {
    expect(tasksPage).toContain("queryKey: tasksQueryKey(projectId)");
    expect(tasksPage).toContain('action: "retry_batch"');
    expect(tasksPage).toContain("useBatchActionSummary");
    expect(tasksPage).toContain("useConfirm");
    expect(tasksPage).toContain("queueRetrySelected");
  });

  it("does not add a second EventSource to queue integration owners", () => {
    expect(source).not.toContain("new EventSource");
    expect(tasksPage).not.toContain("new EventSource");
  });

  it("mounts the scenario navigation above the project content", () => {
    expect(source).toContain("<ProjectNavigation");
    expect(source).toContain("stages={nav}");
    expect(source).toContain("tools={studioTools}");
    expect(source.indexOf("<ProjectNavigation")).toBeLessThan(source.indexOf("<main"));
  });
});
