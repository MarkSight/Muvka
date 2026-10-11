/**
 * 重试 / 重新生成入口的接线守卫（源码文本断言，§7A Q5）。
 *
 * 为什么读源码：这些入口分散在任务页、阶段矩阵、制作页和画布，逐个挂载要各备一套查询；
 * 要守的结构事实是「失败行的重试按钮都走 `TaskRetryButton`（→ `retryPolicy`），视频覆盖确认走统一文案」，
 * 漏掉一处就会出现同一失败在不同页面文案不一致、可能重复的重试不弹确认。
 * 行为细节由 `lib/client/retryPolicy.test.ts` 与 `components/queue/QueueTaskCard.retry.dom.test.tsx` 覆盖。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

function read(relative: string): string {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
}

describe("失败行重试按钮共用 TaskRetryButton", () => {
  it.each(["./tasks/page.tsx", "./promo_batch/page.tsx"])("%s", (file) => {
    const source = read(file);
    expect(source).toContain("<TaskRetryButton");
    // 失败行里不得再自己渲染裸的 `{t.retry}` 按钮（页面级「加载失败重试」除外，它们不在 retry.mutate 旁）
    expect(source).not.toMatch(/retry\.mutate\([^)]*\)\}\s*>\s*\{[^}]*\}\s*\{t\.retry\}/);
  });

  it("任务卡（队列面板与窄屏任务页共用）自带确认门", () => {
    const source = read("../../../components/queue/QueueTaskCard.tsx");
    expect(source).toContain("useRetryGuard");
    expect(source).toContain("retryActionLabel");
  });
});

describe("视频重新生成确认", () => {
  it("制作页按失败码选按钮语义，覆盖确认写明再次消耗积分", () => {
    const source = read("./production/page.tsx");
    expect(source).toContain("latestVideoFailureReason(taskRows, track.id)");
    expect(source).toContain("regenerateCreditsConfirm(t)");
    expect(source).toContain("retryConfirm(retryKind, t)");
  });

  it("画布视频轨覆盖确认用同一份文案", () => {
    expect(read("../../../components/canvas/InfiniteCanvas.tsx")).toContain(
      "regenerateCreditsConfirm(t)",
    );
  });
});
