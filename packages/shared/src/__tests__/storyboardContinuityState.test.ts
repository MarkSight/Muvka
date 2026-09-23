import { describe, expect, it } from "vitest";
import {
  ShotContinuityStateSchema,
  VideoDescSchema,
  readShotContinuityState,
} from "../storyboard.js";

const completeState = {
  version: 1 as const,
  timeOfDay: "night",
  weather: "heavy rain",
  characters: [
    {
      characterAssetId: "char_lin",
      costume: { assetId: "drv_lin_raincoat", description: "yellow raincoat" },
      injury: "small cut on left palm",
      heldPropAssetIds: ["prop_key"],
    },
    {
      characterAssetId: "char_qiao",
      costume: { assetId: null, description: "dark station uniform" },
      injury: "",
      heldPropAssetIds: [],
    },
  ],
  predecessorStoryboardId: "sb_ep2_01",
  allowedChanges: [{ field: "characters.char_lin.heldPropAssetIds", reason: "林砚拾起黄铜钥匙" }],
};

describe("ShotContinuityState", () => {
  it("keeps old VideoDesc rows and explicit empty legacy state readable", () => {
    expect(VideoDescSchema.parse({})).not.toHaveProperty("continuityState");
    expect(VideoDescSchema.parse({ continuityState: {} }).continuityState).toEqual({});
    expect(readShotContinuityState(undefined)).toEqual({
      status: "unavailable",
      reason: "missing",
    });
    expect(readShotContinuityState({})).toEqual({
      status: "unavailable",
      reason: "legacy_empty",
    });
  });

  it("round-trips complete time, weather, character state and allowed changes", () => {
    const parsed = ShotContinuityStateSchema.parse(completeState);
    expect(parsed).toEqual(completeState);
    expect(readShotContinuityState(parsed)).toEqual({ status: "available", value: parsed });
  });

  it("rejects duplicate character states", () => {
    expect(
      ShotContinuityStateSchema.safeParse({
        ...completeState,
        characters: [completeState.characters[0], completeState.characters[0]],
      }).success,
    ).toBe(false);
  });

  it("rejects empty change reasons and bounded arrays that overflow", () => {
    expect(
      ShotContinuityStateSchema.safeParse({
        ...completeState,
        allowedChanges: [{ field: "weather", reason: "" }],
      }).success,
    ).toBe(false);
    expect(
      ShotContinuityStateSchema.safeParse({
        ...completeState,
        allowedChanges: Array.from({ length: 65 }, (_, index) => ({
          field: `characters.char_lin.state${index}`,
          reason: "剧情变化",
        })),
      }).success,
    ).toBe(false);
    expect(
      ShotContinuityStateSchema.safeParse({
        ...completeState,
        characters: [
          {
            ...completeState.characters[0],
            heldPropAssetIds: Array.from({ length: 33 }, (_, index) => `prop_${index}`),
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("reports an unknown version as unavailable instead of coercing it", () => {
    expect(readShotContinuityState({ ...completeState, version: 2 })).toEqual({
      status: "unavailable",
      reason: "unsupported_version",
    });
  });
});
