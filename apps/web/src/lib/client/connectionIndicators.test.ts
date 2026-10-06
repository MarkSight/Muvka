import { describe, expect, it } from "vitest";
import { DICTIONARIES } from "../i18n/dictionaries";
import {
  busyKindsFromTasks,
  connectionEntries,
  connectionStatusDescription,
} from "./connectionIndicators";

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

describe("connection status descriptions (F-035)", () => {
  const dict = DICTIONARIES.zh;
  const conn = (state: "connected" | "disconnected" | "unknown") => ({
    providerName: "OpenAI",
    state,
  });

  it("explains each of the four states in plain words and never shows a bare question mark", () => {
    const connected = connectionStatusDescription(dict, "文本", conn("connected"), false);
    const failed = connectionStatusDescription(dict, "文本", conn("disconnected"), false);
    const untested = connectionStatusDescription(dict, "文本", conn("unknown"), false);
    const busy = connectionStatusDescription(dict, "文本", conn("connected"), true);
    expect(connected).toContain(dict.connStatusConnected);
    expect(failed).toContain(dict.connStatusDisconnected);
    expect(untested).toContain(dict.connStatusUntested);
    expect(busy).toContain(dict.connStatusBusy);
    expect(new Set([connected, failed, untested, busy]).size).toBe(4);
    for (const text of [connected, failed, untested, busy]) {
      expect(text).not.toMatch(/ — \?$/);
      expect(text).toContain("OpenAI");
    }
  });

  it("describes a missing connection and a busy modality without a connection", () => {
    expect(connectionStatusDescription(dict, "视频", null, false)).toContain(
      dict.connStatusNotConfigured,
    );
    expect(connectionStatusDescription(dict, "视频", null, true)).toContain(dict.connStatusBusy);
  });
});
