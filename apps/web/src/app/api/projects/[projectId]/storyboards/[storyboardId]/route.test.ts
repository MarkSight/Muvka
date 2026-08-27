import { describe, expect, it } from "vitest";
import { PatchBody } from "./contract";

describe("storyboard row PATCH contract (D-009)", () => {
  it("accepts blocking as an unvalidated passthrough (validated downstream by applyStoryboardEdit)", () => {
    expect(PatchBody.safeParse({ blocking: {} }).success).toBe(true);
    expect(
      PatchBody.safeParse({
        blocking: { version: 1, stage: { widthM: 10, depthM: 8 }, actors: [], camera: {} },
      }).success,
    ).toBe(true);
  });

  it("still validates the other fields it already covered", () => {
    expect(PatchBody.safeParse({ cameraIntensity: "extreme" }).success).toBe(false);
    expect(PatchBody.safeParse({ shotSize: "close_up" }).success).toBe(true);
  });
});
