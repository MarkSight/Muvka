// @vitest-environment jsdom
// 守护生成白框反馈与终态清理；事故见 docs/fixlog/2026-10-07-generation-feedback.md。
import { I18nProvider } from "@/lib/i18n/provider";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "@testing-library/jest-dom/vitest";
import { CreationCandidateCard } from "./CreationCandidateCard";
import { type TimelineOutputRow, timelineRequestView } from "./creationTimelineModel";

beforeEach(() => localStorage.clear());
afterEach(cleanup);

function candidate(state: string, requestState = "running", mediaKind = "image") {
  const output: TimelineOutputRow = {
    id: "feedback-output",
    requestId: "feedback-request",
    ordinal: 0,
    state,
    mediaKind,
    mediaVersionId: state === "ready" ? "feedback-media" : null,
  };
  const request = timelineRequestView(
    {
      id: output.requestId,
      state: requestState,
      createdAt: 0,
      modality: mediaKind,
      aspect: "16:9",
      promptText: "cat",
    },
    [output],
  );
  const visibleOutput = request.outputs[0];
  return visibleOutput ? <CreationCandidateCard request={request} output={visibleOutput} /> : null;
}

describe("regression: 生成白框缺少反馈（2026-10-07）", () => {
  it.each(["accepted", "queued"])("%s 请求的占位候选显示排队反馈", (state) => {
    render(<I18nProvider>{candidate("placeholder", state)}</I18nProvider>);
    expect(screen.getByRole("status")).toHaveTextContent("Queued");
  });

  it.each(["image", "video", "audio"])("%s 在首帧到达前显示生成反馈", (kind) => {
    const { container } = render(
      <I18nProvider>{candidate("placeholder", "running", kind)}</I18nProvider>,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Running");
    expect(container.querySelector("[data-generation-wave-loader]")).toHaveAttribute(
      "aria-hidden",
      "true",
    );
  });

  it.each([
    ["en", "Running"],
    ["zh", "生成中"],
    ["ja", "生成中"],
  ])("%s 物化候选显示可见本地化反馈", (locale, message) => {
    localStorage.setItem("mal_locale", locale);
    render(<I18nProvider>{candidate("materializing", "queued")}</I18nProvider>);
    expect(screen.getByRole("status")).toHaveTextContent(message);
    expect(screen.getByRole("status")).toBeVisible();
  });

  it.each(["ready", "failed", "quarantined", "deleted"])("%s 到达后移除等待反馈", (state) => {
    const { container, rerender } = render(
      <I18nProvider>{candidate("materializing")}</I18nProvider>,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Running");
    rerender(<I18nProvider>{candidate(state)}</I18nProvider>);
    expect(screen.queryByRole("status")).toBeNull();
    expect(container.querySelector("[data-generation-wave-loader]")).toBeNull();
    if (state === "ready") expect(screen.getByRole("img", { name: "cat" })).toBeVisible();
    else if (state === "deleted") expect(container.querySelector("[data-candidate-id]")).toBeNull();
    else expect(screen.getByRole("alert")).toBeVisible();
  });

  it("完成候选与仍生成的兄弟候选各自显示正确状态", () => {
    render(
      <I18nProvider>
        {candidate("ready")}
        {candidate("materializing")}
      </I18nProvider>,
    );
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(screen.getByRole("img", { name: "cat" })).toBeVisible();
  });
});
