import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  type QueueTask,
  QueueTaskCard,
  formatTaskDuration,
  getTaskNavigationPath,
} from "./QueueTaskCard";

function task(overrides: Partial<QueueTask> = {}): QueueTask {
  return {
    id: "task-1",
    projectId: "project-1",
    type: "video_generation",
    relatedObject: { kind: "video_track", id: "track-1" },
    model: "model",
    description: "Generate video",
    state: "running",
    startTime: 1_000,
    endTime: null,
    failureReason: null,
    retryCount: 0,
    createdAt: 1_000,
    thumbnailPath: null,
    ...overrides,
  };
}

describe("GlobalQueueWidget queue card contract", () => {
  it("formats seconds, minutes, and hours from real task timestamps", () => {
    expect(formatTaskDuration({ startTime: 1_000, endTime: 5_000 }, 9_000)).toBe("4s");
    expect(formatTaskDuration({ startTime: 0, endTime: 61_000 }, 9_000)).toBe("1m 1s");
    expect(formatTaskDuration({ startTime: 0, endTime: 3_661_000 }, 9_000)).toBe("1h 1m 1s");
  });

  it("navigates only to known project-local destinations", () => {
    expect(getTaskNavigationPath(task())).toBe(
      "/p/project-1/production?objectKind=video_track&objectId=track-1&focus=videoTrack%3Atrack-1",
    );
    expect(getTaskNavigationPath(task({ relatedObject: { kind: "asset", id: "asset-1" } }))).toBe(
      "/p/project-1/assets?objectKind=asset&objectId=asset-1",
    );
    expect(getTaskNavigationPath(task({ relatedObject: { kind: "unknown", id: "x" } }))).toBeNull();
  });

  it("renders an active card with the real state and cancel action", () => {
    const html = renderToStaticMarkup(
      <QueueTaskCard task={task()} onCancel={() => undefined} onNavigate={() => undefined} />,
    );
    expect(html).toContain("Generate video");
    expect(html).toContain("Running");
    expect(html).toContain("Cancel");
    expect(html).toContain("View");
  });

  it("renders a failed card with retry action and failure detail", () => {
    const html = renderToStaticMarkup(
      <QueueTaskCard
        task={task({ state: "failed", failureReason: "provider failed" })}
        onRetry={() => undefined}
      />,
    );
    expect(html).toContain("Failed");
    expect(html).toContain("provider failed");
    expect(html).toContain("Retry");
  });

  it("renders a delete action only on failed cards", () => {
    const failedHtml = renderToStaticMarkup(
      <QueueTaskCard
        task={task({ state: "failed", failureReason: "provider failed" })}
        onRetry={() => undefined}
        onDelete={() => undefined}
      />,
    );
    expect(failedHtml).toContain('aria-label="Delete"');
    const activeHtml = renderToStaticMarkup(
      <QueueTaskCard task={task()} onCancel={() => undefined} onDelete={() => undefined} />,
    );
    expect(activeHtml).not.toContain('aria-label="Delete"');
    const withoutHandlerHtml = renderToStaticMarkup(
      <QueueTaskCard task={task({ state: "failed" })} onRetry={() => undefined} />,
    );
    expect(withoutHandlerHtml).not.toContain('aria-label="Delete"');
  });

  it("相对 thumbnailPath 渲染为媒体路由地址，而不是相对页面解析的 404 路径", () => {
    const html = renderToStaticMarkup(
      <QueueTaskCard task={task({ thumbnailPath: "storage/images/a b.png" })} />,
    );
    expect(html).toContain('src="/api/projects/project-1/media?path=storage%2Fimages%2Fa%20b.png"');
    expect(html).not.toContain('src="storage/');
  });

  it("绝对 URL 的缩略图原样使用", () => {
    const html = renderToStaticMarkup(
      <QueueTaskCard task={task({ thumbnailPath: "https://cdn.example.com/t.png" })} />,
    );
    expect(html).toContain('src="https://cdn.example.com/t.png"');
  });

  it("falls back to an icon when a thumbnail is unavailable", () => {
    const html = renderToStaticMarkup(<QueueTaskCard task={task({ thumbnailPath: null })} />);
    expect(html).not.toContain("<img");
  });

  // The failed-tab batch bar is the only place a stuck failure can be cleared in
  // bulk, so its HTTP wiring is pinned here: the retry path must stay batch-shaped
  // and the delete path must hit the same route with its own action.
  it("wires the failed-tab batch bar to both batch actions", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./GlobalQueueWidget.tsx", import.meta.url)),
      "utf8",
    );
    expect(source).toContain('json: { action: "retry_batch", taskIds }');
    expect(source).toContain('json: { action: "delete_batch", taskIds }');
    // A batch delete is irreversible — it must be gated behind a destructive
    // confirm and must reuse the shared count message.
    expect(source).toContain("queueDeleteSelectedConfirm");
    expect(source).toContain("destructive: true");
    expect(source).toContain("t.queueDeleteSelected");
  });
});
