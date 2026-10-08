// @vitest-environment jsdom
import { I18nProvider } from "@/lib/i18n/provider";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { CreationCandidateCard } from "./CreationCandidateCard";
import { type TimelineOutputRow, timelineRequestView } from "./creationTimelineModel";

beforeEach(() => {
  localStorage.clear();
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
    this.dispatchEvent(new Event("close"));
  };
});
afterEach(cleanup);

function setup(
  overrides: Partial<TimelineOutputRow> = {},
  wired = true,
  deletingOutputId?: string,
) {
  const request = timelineRequestView(
    {
      id: "req_surface",
      state: "succeeded",
      createdAt: 0,
      modality: "image",
      promptText: "cat",
    },
    [
      {
        id: "out_surface",
        requestId: "req_surface",
        ordinal: 0,
        state: "ready",
        mediaVersionId: "mv_surface",
        mediaKind: "image",
        ...overrides,
      },
    ],
  );
  const output = request.outputs[0]!;
  const onDelete = vi.fn();
  const view = render(
    <I18nProvider>
      <CreationCandidateCard
        request={request}
        output={output}
        onDelete={wired ? onDelete : undefined}
        deletingOutputId={deletingOutputId}
      />
    </I18nProvider>,
  );
  return { ...view, output, request, onDelete };
}

describe("生成结果卡面删除入口", () => {
  it.each(["image", "video"])("%s 删除入口属于媒体画框", (mediaKind) => {
    setup({ mediaKind });
    const button = screen.getByRole("button", { name: "Delete candidate" });
    expect(button.closest(".creation-candidate-frame")).not.toBeNull();
  });

  it("音频删除属于播放器行，失败删除仍属于状态条", () => {
    const { unmount } = setup({ mediaKind: "audio" });
    expect(
      screen.getByRole("button", { name: "Delete candidate" }).closest(".creation-candidate-audio"),
    ).not.toBeNull();
    unmount();
    setup({ state: "failed", mediaVersionId: null, errorReason: "Generation cancelled" });
    expect(
      screen.getByRole("button", { name: "Delete candidate" }).closest("[data-candidate-terminal]"),
    ).not.toBeNull();
  });

  it("删除等待时显示忙碌并阻止重复确认", () => {
    const { onDelete } = setup({}, true, "out_surface");
    const button = screen.getByRole("button", { name: "Delete candidate" });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
    fireEvent.click(button);
    expect(onDelete).not.toHaveBeenCalled();
  });

  it("删除入口只显示图标，同时保留名称和 tooltip", () => {
    setup();
    const button = screen.getByRole("button", { name: "Delete candidate" });
    expect(button.textContent).toBe("");
    expect(button).toHaveAttribute("title", "Delete candidate");
  });

  it.each(["Generation cancelled", "CUDA out of memory"])(
    "终态 %s 使用状态条且技术原因仍可展开",
    (errorReason) => {
      const { container } = setup({ state: "failed", mediaVersionId: null, errorReason });
      const terminal = container.querySelector("[data-candidate-terminal]");
      expect(terminal).not.toBeNull();
      expect(terminal).toHaveAttribute(
        "data-candidate-terminal",
        errorReason.includes("cancelled") ? "cancelled" : "failed",
      );
      expect(container.querySelector(".creation-candidate-frame")).toBeNull();
      expect(container.querySelector("details code")).toHaveTextContent(errorReason);
      expect(screen.getByRole("button", { name: "Delete candidate" })).toBeEnabled();
    },
  );

  it.each(["image", "video", "audio"] as const)("%s 卡面直接确认删除目标候选", (mediaKind) => {
    const { onDelete, output, request } = setup({ mediaKind });
    fireEvent.click(screen.getByRole("button", { name: "Delete candidate" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Delete this candidate permanently?")).toBeVisible();
    expect(onDelete).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete candidate" }));
    expect(onDelete).toHaveBeenCalledExactlyOnceWith(output, request);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("取消与 Escape 保留结果且不调用删除", () => {
    const { onDelete } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Delete candidate" }));
    fireEvent.click(
      within(screen.getByRole("dialog")).getAllByRole("button", { name: "Cancel" }).at(-1)!,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Delete candidate" }));
    fireEvent(screen.getByRole("dialog"), new Event("cancel", { cancelable: true }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onDelete).not.toHaveBeenCalled();
  });

  it("没有媒体的失败结果也能从卡面删除", () => {
    const { onDelete } = setup({ state: "failed", mediaVersionId: null, errorReason: "failed" });
    fireEvent.click(screen.getByRole("button", { name: "Delete candidate" }));
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Delete candidate" }),
    );
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it("未接线的删除入口可见但禁用并解释", () => {
    setup({}, false);
    const button = screen.getByRole("button", { name: "Delete candidate" });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("title", "This action is not available on this surface.");
  });

  it("生成中的删除按动作能力禁用", () => {
    const { onDelete } = setup({ state: "materializing", mediaVersionId: null });
    const button = screen.getByRole("button", { name: "Delete candidate" });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(onDelete).not.toHaveBeenCalled();
  });

  it.each([
    ["en", "Delete candidate", "Delete this candidate permanently?"],
    ["zh", "删除候选", "永久删除这个生成结果？"],
    ["ja", "候補を削除", "この生成結果を完全に削除しますか？"],
  ])("%s 卡面和确认框复用本地化文案", (locale, label, message) => {
    localStorage.setItem("mal_locale", locale);
    setup();
    fireEvent.click(screen.getByRole("button", { name: label }));
    expect(within(screen.getByRole("dialog")).getByText(message)).toBeVisible();
    expect(within(screen.getByRole("dialog")).getByRole("button", { name: label })).toBeVisible();
  });
});
