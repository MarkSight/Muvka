import { planDeclaresNoVariants } from "@/lib/derivedAssetPlan";
import { describe, expect, it } from "vitest";
import { splitMissingKeyframeFailures } from "../mediaCandidateStripModel";
import { imageStepState } from "./ProductionStep";

describe("what the next production button offers", () => {
  const image = { id: "image1", filePath: "storage/images/1.png", state: "succeeded" };
  it("reuses imported and legacy images and waits for an outstanding job", () => {
    expect(imageStepState(true, [], false)).toBe("ready");
    expect(imageStepState(false, [], true)).toBe("waiting");
    expect(imageStepState(false, [], false)).toBe("missing");
  });
  it("offers even a single usable candidate and advances only after adoption", () => {
    expect(imageStepState(false, [image], false)).toBe("review");
    expect(imageStepState(false, [{ ...image, selected: true }], false)).toBe("ready");
  });
  it("keeps a blocked or stale selected file out of downstream work", () => {
    for (const gateStatus of ["fail", "stale"]) {
      const blocked = { ...image, gateStatus, selected: true };
      expect(imageStepState(true, [blocked], false)).toBe("missing");
      expect(imageStepState(true, [blocked, { ...image, id: "image2" }], false)).toBe("review");
    }
  });
  it("recognizes an explicit director decision and leaves free-form plans to the analyzer", () => {
    expect(planDeclaresNoVariants("⑦ 衍生资产预划清单\n- **无需衍生资产。**")).toBe(true);
    expect(planDeclaresNoVariants("① 竹林\n⑦ 无名需夜行装")).toBe(false);
    expect(planDeclaresNoVariants("")).toBe(false);
  });
  it("routes prompt and video errors to their own track and keeps unrelated errors", () => {
    const other = { id: "t4", code: "provider_unavailable" };
    expect(
      splitMissingKeyframeFailures([
        { trackId: "t1", code: "video_track_first_frame_missing" },
        { trackId: "t2", code: "video_track_keyframes_missing" },
        { targetId: "t3", code: "reference_capacity_insufficient" },
        other,
      ]),
    ).toEqual({ missingKeyframeTrackIds: ["t1", "t2", "t3"], otherFailures: [other] });
  });
});
