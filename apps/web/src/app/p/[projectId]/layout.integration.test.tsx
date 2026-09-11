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
    expect(source).toContain("useTaskNotifications(params.projectId)");
    expect(source).toContain("useDocumentBadge(params.projectId)");
  });

  it("keeps tasks page query key and adds the failed-subset action", () => {
    expect(tasksPage).toContain('queryKey: ["tasks", projectId]');
    expect(tasksPage).toContain('action: "retry_batch"');
    expect(tasksPage).toContain("useBatchActionSummary");
    expect(tasksPage).toContain("useConfirm");
    expect(tasksPage).toContain("queueRetrySelected");
  });

  it("does not add a second EventSource to queue integration owners", () => {
    expect(source).not.toContain("new EventSource");
    expect(tasksPage).not.toContain("new EventSource");
  });
});
