import { describe, expect, it } from "vitest";
import {
  BREAKDOWN_MAX_SOURCE_MS,
  BREAKDOWN_MAX_VISION_SHOTS,
  BREAKDOWN_SEGMENT_MS,
  BreakdownDialogueSchema,
  BreakdownParamsSchema,
} from "./referenceBreakdown.js";

describe("BreakdownParamsSchema", () => {
  it("空对象取默认值：阈值 0.3、最短镜头 500ms、开启视觉", () => {
    expect(BreakdownParamsSchema.parse({})).toEqual({
      sceneThreshold: 0.3,
      minShotMs: 500,
      vision: true,
    });
  });

  it("边界值可过，越界、非 0.05 步长与多余字段被拒", () => {
    expect(BreakdownParamsSchema.safeParse({ sceneThreshold: 0.1, minShotMs: 200 }).success).toBe(
      true,
    );
    expect(BreakdownParamsSchema.safeParse({ sceneThreshold: 0.6, minShotMs: 5000 }).success).toBe(
      true,
    );
    expect(BreakdownParamsSchema.safeParse({ sceneThreshold: 0.35 }).success).toBe(true);
    for (const patch of [
      { sceneThreshold: 0.05 },
      { sceneThreshold: 0.65 },
      { sceneThreshold: 0.32 },
      { minShotMs: 199 },
      { minShotMs: 5001 },
      { minShotMs: 500.5 },
      { extra: 1 },
    ]) {
      expect(BreakdownParamsSchema.safeParse(patch).success, JSON.stringify(patch)).toBe(false);
    }
  });
});

describe("BreakdownDialogueSchema", () => {
  const chunk = {
    index: 0,
    startMs: 0,
    endMs: 1000,
    done: true,
    lines: [{ startMs: 0, endMs: 500, text: "你好" }],
  };

  it("接受五种台词状态", () => {
    for (const value of [
      { state: "unrecognized", reason: "not_started" },
      { state: "unrecognized", reason: "transcription_provider_missing" },
      { state: "no_audio" },
      { state: "pending", taskId: "tsk_1", chunks: [chunk] },
      { state: "recognized", providerName: "p", modelName: "m", chunks: [chunk] },
      { state: "failed", code: "transcription_unreachable", chunks: [] },
      { state: "cancelled", code: "cancelled", chunks: [chunk] },
    ]) {
      expect(BreakdownDialogueSchema.safeParse(value).success, JSON.stringify(value)).toBe(true);
    }
  });

  it("拒绝未知状态、缺字段与多余字段", () => {
    expect(BreakdownDialogueSchema.safeParse({ state: "unknown" }).success).toBe(false);
    expect(BreakdownDialogueSchema.safeParse({ state: "pending", chunks: [] }).success).toBe(false);
    expect(BreakdownDialogueSchema.safeParse({ state: "no_audio", extra: 1 }).success).toBe(false);
  });
});

describe("上限常量", () => {
  it("时长 30 分钟、300 镜、120 秒分段", () => {
    expect(BREAKDOWN_MAX_SOURCE_MS).toBe(1_800_000);
    expect(BREAKDOWN_MAX_VISION_SHOTS).toBe(300);
    expect(BREAKDOWN_SEGMENT_MS).toBe(120_000);
  });
});
