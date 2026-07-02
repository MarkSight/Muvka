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
    expect(source).toContain(
      'className="btn-ghost inline-flex items-center gap-1 whitespace-nowrap px-2 py-0.5 text-xs"',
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
