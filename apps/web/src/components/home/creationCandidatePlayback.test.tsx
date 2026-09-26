/**
 * F-016 单例播放（DOM 集成）：结果网格里同一时间只有一项在播放。
 *
 * 真实挂载时间线里的两个视频候选，点 `MediaPreview` 自己的播放按钮驱动。
 * jsdom 没有实现 `HTMLMediaElement.play`，所以给它打桩；`pause` 用 spy 观察协调结果。
 * 契约来源：docs/designs/2026-09-13-首页规范与owner回归.md（F-016 回填落点，
 * 同组协调 owner 是 `mediaPlaybackGroup`）。
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { I18nProvider } from "@/lib/i18n/provider";
import { CreationTimeline } from "./CreationTimeline";
import type { TimelineRequestWithOutputs } from "./creationTimelineModel";

function videoRequest(): TimelineRequestWithOutputs {
  return {
    id: "req_1",
    state: "succeeded",
    createdAt: Date.UTC(2026, 0, 1),
    modality: "video",
    promptText: "two shots of a lighthouse",
    outputs: [
      {
        id: "out_a",
        requestId: "req_1",
        ordinal: 0,
        state: "ready",
        mediaKind: "video",
        mediaVersionId: "mv_a",
      },
      {
        id: "out_b",
        requestId: "req_1",
        ordinal: 1,
        state: "ready",
        mediaKind: "video",
        mediaVersionId: "mv_b",
      },
    ],
  };
}

function renderTimeline(requests: TimelineRequestWithOutputs[]) {
  return render(
    <I18nProvider>
      <CreationTimeline requests={requests} />
    </I18nProvider>,
  );
}

let playSpy: ReturnType<typeof vi.spyOn>;
let pauseSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  playSpy = vi
    .spyOn(HTMLMediaElement.prototype, "play")
    .mockImplementation(() => Promise.resolve());
  pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  playSpy.mockRestore();
  pauseSpy.mockRestore();
});

describe("CreationTimeline candidate playback (F-016)", () => {
  it("routes every candidate through MediaPreview with the authorized version URL", () => {
    const { container } = renderTimeline([videoRequest()]);
    const sources = [...container.querySelectorAll("video")].map((video) =>
      video.getAttribute("src"),
    );
    expect(sources).toEqual(["/api/media-versions/mv_a", "/api/media-versions/mv_b"]);
    for (const video of container.querySelectorAll("video")) {
      expect(video.getAttribute("preload")).toBe("metadata");
      expect(video.muted).toBe(true);
      expect(video.autoplay).toBe(false);
    }
  });

  it("pauses the other candidate when one starts playing (single playback)", () => {
    const { container } = renderTimeline([videoRequest()]);
    const videos = [...container.querySelectorAll("video")];
    const first = videos[0];
    const second = videos[1];
    if (!first || !second) throw new Error("expected two candidate videos");

    fireEvent.click(screen.getAllByLabelText("Play")[0]!);

    expect(playSpy.mock.instances).toContain(first);
    expect(playSpy).toHaveBeenCalledTimes(1);
    // 同组另一个候选被暂停，发起播放的那个不被暂停。
    expect(pauseSpy.mock.instances).toContain(second);
    expect(pauseSpy.mock.instances).not.toContain(first);
  });

  it("leaves a lone candidate's playback untouched (no sibling to pause)", () => {
    const single: TimelineRequestWithOutputs = {
      ...videoRequest(),
      outputs: [videoRequest().outputs[0]!],
    };
    renderTimeline([single]);

    fireEvent.click(screen.getAllByLabelText("Play")[0]!);

    expect(playSpy).toHaveBeenCalledTimes(1);
    expect(pauseSpy).not.toHaveBeenCalled();
  });
});
