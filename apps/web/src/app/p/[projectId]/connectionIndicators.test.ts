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
      { type: "asset_feature_extraction", state: "pending" },
      { type: "creative_document_generation", state: "running" },
      { type: "chapter_event_extraction", state: "succeeded" },
      {
        type: "prompt_generation",
        state: "pending",
        relatedObject: { kind: "video_track", id: "trk_1" },
      },
      { type: "video_lipsync", state: "running" },
    ]);

    expect(busy).toEqual(new Set(["image", "text", "video"]));
  });

  it("does not report a provider for active local-only or unknown tasks", () => {
    const busy = busyKindsFromTasks([
      { type: "video_composite", state: "running" },
      { type: "delivery_gate_check", state: "pending" },
      { type: "future_task", state: "running" },
    ]);

    expect(busy).toEqual(new Set());
  });

  it("does not keep video busy after the video task has finished", () => {
    const busy = busyKindsFromTasks([{ type: "video_generation", state: "succeeded" }]);

    expect(busy.has("video")).toBe(false);
  });
});
