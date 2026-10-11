/** 任务卡消费真实live投影，验证三语进度、当前预览与历史任务隔离；来源为2026-10-11骨架容量事故。 */
import type { GenerationStreamSlice } from "@/lib/client/generationStream";
import { DICTIONARIES, type Locale } from "@/lib/i18n/dictionaries";
import { cleanup, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type QueueTask, QueueTaskCard } from "./QueueTaskCard";

const state = vi.hoisted(() => ({
  locale: "en" as Locale,
  stream: null as GenerationStreamSlice | null,
  key: null as string | null | undefined,
}));
vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ locale: state.locale, t: DICTIONARIES[state.locale] }) };
});
vi.mock("@/lib/client/generationStream", () => ({
  useGenerationStream: (key: string | null | undefined) => {
    state.key = key;
    return state.stream;
  },
  isStreaming: (stream: GenerationStreamSlice | null) => stream?.status === "generating",
}));
const task = (overrides: Partial<QueueTask> = {}): QueueTask => ({
  id: "current",
  projectId: "p",
  type: "creative_document_generation",
  relatedObject: { kind: "script_workspace", id: "p:skeleton" },
  model: "mock",
  description: "Generate story skeleton",
  state: "running",
  startTime: 1000,
  endTime: null,
  failureReason: null,
  retryCount: 0,
  createdAt: 1000,
  ...overrides,
});
afterEach(cleanup);

// 对应 docs/fixlog/2026-10-11-skeleton-planning-context.md；只替代hook入口，组件及字典真实执行。
describe("regression: 续生成任务仍显示第0章旧正文（2026-10-11）", () => {
  it.each(["en", "zh", "ja"] as Locale[])("%s显示保存进度、重试原因和当前预览", (locale) => {
    state.locale = locale;
    state.stream = {
      status: "generating",
      text: "第0章旧正文",
      items: [],
      live: {
        stage: {
          kind: "plan",
          position: 21,
          total: 26,
          state: "thinking",
          taskId: "current",
          saved: 20,
          attempt: 4,
          retryReason: "context_limit",
        },
        preview: "当前规划实时输出",
        reasoning: "实际推理",
      },
    };
    render(<QueueTaskCard task={task()} />);
    const t = DICTIONARIES[locale];
    expect(
      screen.getByText(
        t.skeletonGenerationProgress.replace("{saved}", "20").replace("{total}", "26"),
      ),
    ).toBeTruthy();
    expect(screen.getByText("当前规划实时输出")).toBeTruthy();
    expect(screen.queryByText("第0章旧正文")).toBeNull();
    expect(screen.getByText(t.skeletonRetryContext)).toBeTruthy();
    expect(screen.getByText(t.skeletonAttempt.replace("{count}", "4"))).toBeTruthy();
  });

  it.each(["pending", "cancelled", "succeeded", "failed"] as const)(
    "%s任务不订阅新的同目标流",
    (taskState) => {
      render(<QueueTaskCard task={task({ state: taskState })} />);
      expect(state.key).toBeNull();
      expect(screen.queryByText("当前规划实时输出")).toBeNull();
    },
  );

  it("任务ID不同的活动流不显示在当前卡片", () => {
    render(<QueueTaskCard task={task({ id: "other" })} />);
    expect(screen.queryByText("当前规划实时输出")).toBeNull();
  });
});
