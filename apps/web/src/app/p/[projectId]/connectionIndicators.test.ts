import { describe, expect, it } from "vitest";
import { DICTIONARIES } from "../../../lib/i18n/dictionaries";
import { busyKindsFromTasks, connectionEntries } from "./connectionIndicators";

describe("connection indicators", () => {
  it("uses two-character Chinese labels for each model kind", () => {
    expect(connectionEntries("zh", DICTIONARIES.zh).map((entry) => entry.label)).toEqual([
      "文本",
      "图像",
      "视频",
      "语音",
    ]);
  });

  it("marks only the model kind used by active tasks as busy", () => {
    const busy = busyKindsFromTasks([
      { type: "asset_image_generation", state: "running" },
      { type: "chapter_event_extraction", state: "succeeded" },
      { type: "video_generation", state: "pending" },
    ]);

    expect(busy).toEqual(new Set(["image", "video"]));
  });

  it("does not keep video busy after the video task has finished", () => {
    const busy = busyKindsFromTasks([{ type: "video_generation", state: "succeeded" }]);

    expect(busy.has("video")).toBe(false);
  });
});
