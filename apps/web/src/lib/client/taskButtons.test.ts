import { describe, expect, it } from "vitest";
import {
  isEquivalentTaskActive,
  latestCreativeDocumentFailure,
  latestObjectPromptFailure,
  taskButtonState,
} from "./taskButtons";

describe("taskButtons", () => {
  it("detects an active equivalent task by type and related object", () => {
    expect(
      isEquivalentTaskActive(
        [
          {
            type: "asset_image_generation",
            state: "running",
            relatedObject: { kind: "asset", id: "asset_1" },
          },
        ],
        {
          type: "asset_image_generation",
          relatedObject: { kind: "asset", id: "asset_1" },
        },
      ),
    ).toBe(true);
  });

  it("ignores finished tasks and different related objects", () => {
    expect(
      isEquivalentTaskActive(
        [
          {
            type: "asset_image_generation",
            state: "succeeded",
            relatedObject: { kind: "asset", id: "asset_1" },
          },
          {
            type: "asset_image_generation",
            state: "running",
            relatedObject: { kind: "asset", id: "asset_2" },
          },
        ],
        {
          type: "asset_image_generation",
          relatedObject: { kind: "asset", id: "asset_1" },
        },
      ),
    ).toBe(false);
  });

  it("detects equivalent payloads regardless of object key insertion order", () => {
    expect(
      isEquivalentTaskActive(
        [
          {
            type: "prompt_generation",
            state: "pending",
            payload: { target: "storyboard", context: { z: 2, a: 1 } },
          },
        ],
        {
          type: "prompt_generation",
          payload: { context: { a: 1, z: 2 }, target: "storyboard" },
        },
      ),
    ).toBe(true);
  });

  it("returns disabled busy state for active or submitting buttons", () => {
    expect(taskButtonState({ active: true, label: "Generate", activeLabel: "Running" })).toEqual({
      busy: true,
      disabled: true,
      label: "Running",
    });
    expect(
      taskButtonState({ submitting: true, label: "Generate", submittingLabel: "Submitting" }),
    ).toEqual({
      busy: true,
      disabled: true,
      label: "Submitting",
    });
  });

  it("keeps unmet prerequisites disabled without showing a spinner", () => {
    expect(taskButtonState({ disabled: true, label: "Generate", activeLabel: "Running" })).toEqual({
      busy: false,
      disabled: true,
      label: "Generate",
    });
  });
});

describe("latestCreativeDocumentFailure", () => {
  it("新一次成功会清除同一文档的旧失败，其他分集不互相影响", () => {
    const tasks = [
      {
        type: "creative_document_generation",
        state: "failed",
        payload: { target: "shooting_plan", episodeId: "ep_1" },
        failureReason: "old failure",
        createdAt: 1,
      },
      {
        type: "creative_document_generation",
        state: "succeeded",
        payload: { target: "shooting_plan", episodeId: "ep_1" },
        failureReason: null,
        createdAt: 2,
      },
      {
        type: "creative_document_generation",
        state: "failed",
        payload: { target: "shooting_plan", episodeId: "ep_2" },
        failureReason: "other episode",
        createdAt: 3,
      },
    ];

    expect(latestCreativeDocumentFailure(tasks, "shooting_plan", "ep_1")).toBeNull();
    expect(latestCreativeDocumentFailure(tasks, "shooting_plan", "ep_2")).toBe("other episode");
  });
});

describe("latestObjectPromptFailure", () => {
  it("regression: 同一对象提示词成功生成后清除旧错误，执行中和取消不提前清除（2026-06-23）", () => {
    const relatedObject = { kind: "asset", id: "a1" };
    const tasks = [
      {
        type: "prompt_generation",
        state: "failed",
        relatedObject,
        failureReason: "依赖已变化",
        createdAt: 2,
      },
      {
        type: "prompt_generation",
        state: "running",
        relatedObject,
        failureReason: null,
        createdAt: 3,
      },
      {
        type: "prompt_generation",
        state: "cancelled",
        relatedObject,
        failureReason: null,
        createdAt: 4,
      },
    ];

    expect(latestObjectPromptFailure(tasks, relatedObject)).toBe("依赖已变化");
    tasks.push({
      type: "prompt_generation",
      state: "succeeded",
      relatedObject,
      failureReason: null,
      createdAt: 5,
    });
    expect(latestObjectPromptFailure(tasks, relatedObject)).toBeNull();
  });

  it("returns only the newest failed prompt task for the exact object", () => {
    expect(
      latestObjectPromptFailure(
        [
          {
            type: "prompt_generation",
            state: "failed",
            relatedObject: { kind: "asset", id: "a1" },
            failureReason: "旧错误",
            createdAt: 1,
          },
          {
            type: "prompt_generation",
            state: "failed",
            relatedObject: { kind: "asset", id: "a1" },
            failureReason: "依赖已变化",
            createdAt: 2,
          },
          {
            type: "prompt_generation",
            state: "failed",
            relatedObject: { kind: "asset", id: "a2" },
            failureReason: "其他对象错误",
            createdAt: 3,
          },
        ],
        { kind: "asset", id: "a1" },
      ),
    ).toBe("依赖已变化");
  });
});
