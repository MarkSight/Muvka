/**
 * 任务页布局与批量栏的 tripwire：操作列宽度、勾选框归属和批量报价口径。
 *
 * 为什么读源码而不是渲染：任务页是超大客户端组件，渲染要备齐查询、SSE 与字典；
 * 这里防的是「谁在做这一行」这类结构回归（勾选框挂在批量栏还是表格行、报价取
 * 全部失败任务还是所选任务），源码文本断言更直接。
 * 切片用函数名当锚点（`function FailedBatchActions` → `function TaskLiveStream`）。
 * 守护的契约：操作按钮同排且操作列够宽；失败任务勾选框必须落在表格行上（带任务描述
 * aria-label），批量栏只留全选与重试；批量报价只按所选任务的共享类型；流式行优先渲染
 * 结构化条目，最后才回退原始文本。带日期的回归见
 * docs/fixlog/20260702-任务页流式预览幂等隔离.md（用例名里引用的英文文件名与实际
 * 文件不符，见 findings）。
 */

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
    // T-E04-F08-017：临时拼的 `px-2 py-0.5 text-xs` 覆盖已换成共享尺寸原语
    // `.btn-ghost.btn-xs`（§5.2）；`whitespace-nowrap` 才是本条锁的「同排」保证，
    // 它没有变。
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

  // T-E04-F03-021：失败原因首句、全选语义、窄屏卡片、分页与失败分组。
  describe("T-E04-F03-021 contract", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./tasks/page.tsx", import.meta.url)),
      "utf8",
    );

    it("renders a card list below md by reusing QueueTaskCard, and keeps the table from md up", () => {
      expect(source).toContain('from "@/components/queue/QueueTaskCard"');
      expect(source).toContain("<QueueTaskCard");
      expect(source).toContain('className="space-y-2 md:hidden"');
      expect(source).toContain("hidden w-full min-w-[800px]");
      expect(source).toContain("md:table");
    });

    it("puts the select-all-failed checkbox in the table header with an explicit label", () => {
      const head = source.slice(source.indexOf("<thead"), source.indexOf("</thead>"));
      expect(source).toContain("interpolate(t.tasksSelectAllFailed");
      expect(head).toContain("aria-label={selectAllFailedLabel}");
      expect(head).toContain('type="checkbox"');
      // 旧文案「Failed (N)」那种像筛选的标签不再作为全选标签
      expect(source).not.toContain("{t.queueTabFailed} ({tasks.length})");
    });

    it("keeps Stop all unfinished from being truncated on narrow screens", () => {
      const button = source.slice(
        source.indexOf("hasUnfinished ? ("),
        source.indexOf("{t.stopAllTasks}"),
      );
      expect(button).toContain("cancelAll.mutate()");
      expect(button).not.toMatch(/\b(?:truncate|hidden|whitespace-nowrap)\b/);
      expect(source.match(/\{t\.stopAllTasks\}/g)).toHaveLength(1);
    });

    it("consumes the task API pagination via nextCursor and a load-more button", () => {
      expect(source).toContain("nextCursor");
      expect(source).toContain("cursor=");
      expect(source).toContain("t.queueLoadMore");
    });

    it("folds failed tasks with the same description into a counted group", () => {
      expect(source).toContain("groupFailedTasks");
      expect(source).toContain("t.tasksFailedGroupShowMore");
    });

    it("shows the concrete step of creative document tasks in the type column", () => {
      expect(source).toContain("taskStepLabel(t, task)");
    });
  });
});
