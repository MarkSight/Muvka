/** 失败任务卡的重试语义（§7A Q5）：不扣费重试直接提交，可能重复的重试先确认，确认前不提交。 */
import { DICTIONARIES, type Locale } from "@/lib/i18n/dictionaries";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type QueueTask, QueueTaskCard } from "./QueueTaskCard";

const state = vi.hoisted(() => ({ locale: "en" as Locale }));
vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ locale: state.locale, t: DICTIONARIES[state.locale] }) };
});
vi.mock("@/lib/client/generationStream", () => ({
  useGenerationStream: () => null,
  isStreaming: () => false,
}));

const failed = (failureReason: string | null): QueueTask => ({
  id: "task-1",
  projectId: "p",
  type: "video_generation",
  relatedObject: { kind: "video_track", id: "t1" },
  model: "mock",
  description: "shot",
  state: "failed",
  startTime: 1000,
  endTime: 2000,
  failureReason,
  retryCount: 0,
  createdAt: 1000,
});

afterEach(() => {
  cleanup();
  state.locale = "en";
});

describe.each(["en", "zh", "ja"] as Locale[])("失败任务卡重试（%s）", (locale) => {
  const t = DICTIONARIES[locale];

  it("未发出：按钮写「不扣费」，点击直接重试，没有确认框", async () => {
    state.locale = locale;
    const onRetry = vi.fn();
    render(
      <QueueTaskCard task={failed("[comfy_submission_not_delivered] refused")} onRetry={onRetry} />,
    );
    fireEvent.click(screen.getByRole("button", { name: t.retryFree }));
    await vi.waitFor(() => expect(onRetry).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(t.retryDuplicateConfirm)).toBeNull();
    cleanup();
  });

  it("无法确认：点击先出确认框，确认前不提交，确认后提交", async () => {
    state.locale = locale;
    const onRetry = vi.fn();
    render(<QueueTaskCard task={failed("[comfy_submission_unconfirmed] 404")} onRetry={onRetry} />);
    expect(screen.queryByRole("button", { name: t.retryFree })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: t.queueRetry }));
    expect(await screen.findByText(t.retryDuplicateConfirm)).toBeTruthy();
    expect(onRetry).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: t.retryDuplicateConfirmLabel }));
    await vi.waitFor(() => expect(onRetry).toHaveBeenCalledTimes(1));
    cleanup();
  });

  it("无法确认：取消后不提交", async () => {
    state.locale = locale;
    const onRetry = vi.fn();
    render(<QueueTaskCard task={failed("[comfy_submission_unconfirmed] 404")} onRetry={onRetry} />);
    fireEvent.click(screen.getByRole("button", { name: t.queueRetry }));
    await screen.findByText(t.retryDuplicateConfirm);
    // 遮罩与取消按钮都叫「取消」，取最后一个（取消按钮）
    fireEvent.click(screen.getAllByRole("button", { name: t.cancel }).at(-1) as HTMLElement);
    await vi.waitFor(() => expect(screen.queryByText(t.retryDuplicateConfirm)).toBeNull());
    expect(onRetry).not.toHaveBeenCalled();
    cleanup();
  });

  it("其他失败：保持普通「重试」，直接提交", async () => {
    state.locale = locale;
    const onRetry = vi.fn();
    render(<QueueTaskCard task={failed("provider_error: boom")} onRetry={onRetry} />);
    fireEvent.click(screen.getByRole("button", { name: t.queueRetry }));
    await vi.waitFor(() => expect(onRetry).toHaveBeenCalledTimes(1));
    cleanup();
  });
});
