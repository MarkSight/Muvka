import { describe, expect, it } from "vitest";
import { isEquivalentTaskActive, taskButtonState } from "./taskButtons";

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
    expect(taskButtonState({ disabled: true, label: "Generate", activeLabel: "Running" })).toEqual(
      {
        busy: false,
        disabled: true,
        label: "Generate",
      },
    );
  });
});
