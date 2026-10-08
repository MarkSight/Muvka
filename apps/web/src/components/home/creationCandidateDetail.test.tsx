// @vitest-environment jsdom
import { I18nProvider } from "@/lib/i18n/provider";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { CreationCandidateCard } from "./CreationCandidateCard";
import {
  type TimelineOutputRow,
  type TimelineRequestRow,
  timelineRequestView,
} from "./creationTimelineModel";

/*
 * 2026-10-03 卡面收敛（「只显示提示词和图片」）后的详情弹层契约：
 * 卡面只剩媒体帧本身；请求状态、模态/日期、血缘、候选徽标与动作行都只出现在
 * 点击后的详情弹层（共享 `MediaLightbox`）里。入口按媒体类型分流：
 * 图片整幅可点（MediaPreview overlay），视频/音频给「查看详情」角标；
 * 失败候选没有媒体可看，不提供下钻。
 *
 * jsdom 实现了 dialog 元素但没有 showModal/close 语义，装最小 shim（同 useModalDialog.test）。
 */

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement & { open: boolean }) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function (this: HTMLDialogElement & { open: boolean }) {
    if (!this.open) return;
    this.open = false;
    this.dispatchEvent(new Event("close"));
  };
});

afterEach(() => {
  cleanup();
});

const REQUEST_ROW: TimelineRequestRow = {
  id: "req_1",
  state: "succeeded",
  createdAt: Date.UTC(2026, 0, 1),
  modality: "image",
  promptText: "a lighthouse in the storm",
};

function imageRow(overrides: Partial<TimelineOutputRow> = {}): TimelineOutputRow {
  return {
    id: "out_1",
    requestId: "req_1",
    ordinal: 0,
    state: "ready",
    mediaVersionId: "mv_1",
    mediaKind: "image",
    width: 1024,
    height: 1024,
    ...overrides,
  };
}

function renderCard(output: TimelineOutputRow, request: TimelineRequestRow = REQUEST_ROW) {
  const view = timelineRequestView(request, [output]);
  const first = view.outputs[0];
  if (!first) throw new Error("expected one output view");
  return render(
    <I18nProvider>
      <CreationCandidateCard request={view} output={first} />
    </I18nProvider>,
  );
}

describe("CreationCandidateCard detail dialog (2026-10-03 卡面收敛)", () => {
  it("opens from the whole image and shows request meta, badges and actions", () => {
    const onDownload = vi.fn();
    const view = timelineRequestView(REQUEST_ROW, [imageRow()]);
    const output = view.outputs[0];
    if (!output) throw new Error("expected one output view");
    const { container } = render(
      <I18nProvider>
        <CreationCandidateCard request={view} output={output} onDownload={onDownload} />
      </I18nProvider>,
    );

    // 打开前卡面上没有任何动作按钮——F-017 的动作契约整体搬进弹层。
    expect(container.querySelector("[data-candidate-action]")).toBeNull();

    // 图片候选整幅可点：MediaPreview 的 overlay 预览按钮就是详情入口。
    fireEvent.click(screen.getByLabelText("Preview: a lighthouse in the storm"));

    // 请求出处（状态 + 模态 · 日期）与候选徽标都在 meta 槽位里。
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText("Succeeded")).toBeInTheDocument();
    expect(screen.getByText("image · 2026-01-01")).toBeInTheDocument();
    expect(screen.getByText("Ready")).toBeInTheDocument();
    expect(screen.getByText("1:1")).toBeInTheDocument();
    expect(screen.getByText("1024x1024")).toBeInTheDocument();

    // 已接线且能力允许的动作可用；未接线的保持可见、禁用并解释（F-017）。
    const download = container.querySelector<HTMLButtonElement>(
      '[data-candidate-action="download"]',
    );
    expect(download).not.toBeNull();
    expect(download).toHaveAttribute("data-candidate-action-wired", "true");
    expect(download).not.toBeDisabled();
    fireEvent.click(download!);
    expect(onDownload).toHaveBeenCalledTimes(1);

    const archive = container.querySelector<HTMLButtonElement>('[data-candidate-action="archive"]');
    expect(archive).not.toBeNull();
    expect(archive).toBeDisabled();
    // D-013：未接线的原因经 title 提示解释，不静默消失。
    expect(archive).toHaveAttribute("title", "This action is not available on this surface.");
  });

  it("opens from the corner chip for video candidates and keeps the prompt section", () => {
    const view = timelineRequestView({ ...REQUEST_ROW, modality: "video" }, [
      imageRow({ mediaKind: "video", width: 1920, height: 1080, durationMs: 4000 }),
    ]);
    const output = view.outputs[0];
    if (!output) throw new Error("expected one output view");
    const { container } = render(
      <I18nProvider>
        <CreationCandidateCard request={view} output={output} />
      </I18nProvider>,
    );

    fireEvent.click(screen.getByLabelText("View details"));

    expect(screen.getByRole("dialog")).toBeInTheDocument();
    // 提示词既是标题也在可折叠的信息区里。
    expect(screen.getAllByText("a lighthouse in the storm").length).toBeGreaterThan(0);
    expect(screen.getByText("Ready")).toBeInTheDocument();
    // 视频带时长徽标。
    expect(screen.getByText("4s")).toBeInTheDocument();
    // 角标入口不出现在弹层里。
    expect(container.querySelector('[data-candidate-detail="open"]')).not.toBeNull();
  });

  it("runs the two-step delete confirmation inside the dialog", () => {
    const onDelete = vi.fn();
    const view = timelineRequestView(REQUEST_ROW, [imageRow()]);
    const output = view.outputs[0];
    if (!output) throw new Error("expected one output view");
    const { container } = render(
      <I18nProvider>
        <CreationCandidateCard request={view} output={output} onDelete={onDelete} />
      </I18nProvider>,
    );

    fireEvent.click(screen.getByLabelText("Preview: a lighthouse in the storm"));
    fireEvent.click(within(screen.getByRole("dialog")).getByLabelText("Delete candidate"));

    // 两步确认：先出确认行，点确认才真正调用回调。
    expect(screen.getByText("Delete this candidate permanently?")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Confirm delete"));
    expect(onDelete).toHaveBeenCalledTimes(1);
    // 确认后确认行收起。
    expect(screen.queryByText("Delete this candidate permanently?")).toBeNull();
  });

  it("resets the armed delete confirmation when the dialog reopens", () => {
    const onDelete = vi.fn();
    const view = timelineRequestView(REQUEST_ROW, [imageRow()]);
    const output = view.outputs[0];
    if (!output) throw new Error("expected one output view");
    const { container } = render(
      <I18nProvider>
        <CreationCandidateCard request={view} output={output} onDelete={onDelete} />
      </I18nProvider>,
    );

    fireEvent.click(screen.getByLabelText("Preview: a lighthouse in the storm"));
    fireEvent.click(within(screen.getByRole("dialog")).getByLabelText("Delete candidate"));
    expect(screen.getByText("Delete this candidate permanently?")).toBeInTheDocument();

    // 关闭弹层（点击关闭钮），再打开：确认行不应残留。
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByLabelText("Preview: a lighthouse in the storm"));
    expect(screen.queryByText("Delete this candidate permanently?")).toBeNull();
    expect(container.querySelector('[data-candidate-action="delete-confirm"]')).toBeNull();
  });

  it("offers no detail entry for failed candidates (the alert stays on the surface)", () => {
    const { container } = renderCard(
      imageRow({ state: "failed", errorReason: "boom", mediaVersionId: null }),
    );
    expect(container.querySelector('[data-candidate-detail="open"]')).toBeNull();
    expect(container.querySelector("[data-candidate-action]")).toBeNull();
    expect(container.querySelector('[data-candidate-error="true"]')).not.toBeNull();
  });
});
