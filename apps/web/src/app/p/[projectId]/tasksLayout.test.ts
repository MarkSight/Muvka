import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  formatTaskStreamItem,
  taskLiveStreamKey,
  taskStreamKey,
} from "../../../lib/client/taskStreamPreview";

describe("tasks page layout", () => {
  it("keeps task action buttons on one line with enough action-column width", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./tasks/page.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain('className="w-28 px-3 py-2 font-medium"');
    expect(source).toContain('className="w-28 px-3 py-2 text-right"');
    // T-E04-F08-017: the ad-hoc `px-2 py-0.5 text-xs` overrides moved to the
    // shared `.btn-ghost.btn-xs` size primitive (§5.2); `whitespace-nowrap` —
    // the actual "one line" guarantee this case locks — is unchanged.
    expect(source).toContain(
      'className="btn-ghost btn-xs inline-flex items-center gap-1 whitespace-nowrap"',
    );
  });

  it("keeps failed-task checkboxes on their table rows, not as anonymous bar labels（2026-09-05 治理）", () => {
    // 修复前:批量栏内联渲染每个失败任务的勾选框,标签只有任务类型——同类
    // 多个失败任务时勾选框互相不可辨认,用户无法知道自己勾的是哪条。
    // 锁定:勾选框必须落在表格行上(带任务描述 aria-label),批量栏只留全选+重试。
    const source = readFileSync(
      fileURLToPath(new URL("./tasks/page.tsx", import.meta.url)),
      "utf8",
    );

    const barStart = source.indexOf("function FailedBatchActions");
    const barEnd = source.indexOf("function TaskLiveStream", barStart);
    expect(barStart).toBeGreaterThan(0);
    expect(barEnd).toBeGreaterThan(barStart);
    const bar = source.slice(barStart, barEnd);
    expect(bar).toContain("selection.replaceAll(tasks.map((task) => task.id))");
    expect(bar).not.toContain("selection.toggle(task.id)");
    expect(bar).not.toContain(
      'type="checkbox"\n          checked={selection.selected.has(task.id)}',
    );

    // 表格行勾选框与该行任务绑定。
    expect(source).toContain("failedSelection.selected.has(task.id)");
    expect(source).toContain(
      "aria-label={`${t.queueRetry}: ${taskDescription(t, task) || task.type}`}",
    );
  });

  it("quotes batch cost only from the selected tasks' shared type", () => {
    // 修复前:报价类型取全部失败任务的第一条,与所选任务的实际类型可能不符;
    // 混合类型选择时按单一类型报价,确认弹窗会误述整批。
    const source = readFileSync(
      fileURLToPath(new URL("./tasks/page.tsx", import.meta.url)),
      "utf8",
    );
    expect(source).toContain(
      "const selectedTypes = new Set(selectedTasks.map((task) => task.type));",
    );
    expect(source).toContain("selectedTaskType: TaskType | null");
    expect(source).toContain(
      "useBatchActionSummary(projectId, selectedTaskType, selection.selected.size)",
    );
  });

  it("renders structured streaming items before falling back to raw text", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./tasks/page.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("stream.items.length > 0");
    expect(source).toContain("<StreamingItemList");
    expect(source).toContain("<StreamingTextView");
  });

  it("formats structured streaming task rows from known JSON task shapes", () => {
    expect(formatTaskStreamItem({ title: "第1章", outline: "开端" })).toEqual({
      primary: "第1章",
      secondary: "开端",
    });
    expect(formatTaskStreamItem({ coreEvent: "相遇", notes: "保留" })).toEqual({
      primary: "相遇",
      secondary: "保留",
    });
    expect(formatTaskStreamItem({ name: "主角", description: "人物资产" })).toEqual({
      primary: "主角",
      secondary: "人物资产",
    });
  });

  it("regression: 终态任务不订阅同一对象的当前流式预览（20260702-task-stream-idempotency.md）", () => {
    const failed = {
      type: "chapter_writing",
      state: "failed",
      relatedObject: { kind: "chapter", id: "chp_1" },
    };
    const running = {
      ...failed,
      state: "running",
    };

    expect(taskStreamKey(failed, "p1")).toBe("chapter:chp_1");
    expect(taskLiveStreamKey(failed, "p1")).toBeNull();
    expect(taskLiveStreamKey(running, "p1")).toBe("chapter:chp_1");
  });
});
