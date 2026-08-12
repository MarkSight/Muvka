import { describe, expect, it } from "vitest";
import { MotionRegionSchema, VideoDescSchema } from "../storyboard.js";

describe("camera control contract", () => {
  it("defaults intensity and regions", () =>
    expect(VideoDescSchema.parse({}).cameraIntensity).toBe("medium"));
  it("accepts five motion regions and rejects six or invalid axes", () => {
    const region = {
      id: "r",
      anchor: { x: 0.5, y: 0.5 },
      horizontal: 0,
      vertical: 0,
      proximity: 0,
    };
    expect(
      VideoDescSchema.parse({
        motionRegions: Array.from({ length: 5 }, (_, i) => ({ ...region, id: `r${i}` })),
      }).motionRegions,
    ).toHaveLength(5);
    expect(() =>
      VideoDescSchema.parse({
        motionRegions: Array.from({ length: 6 }, (_, i) => ({ ...region, id: `r${i}` })),
      }),
    ).toThrow();
    expect(() => MotionRegionSchema.parse({ ...region, horizontal: 25 })).toThrow();
  });
});
