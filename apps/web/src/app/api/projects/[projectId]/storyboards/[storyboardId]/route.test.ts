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

  it("no longer recognises the retired associateAssetsIds spelling", () => {
    // 旧拼写的归一化分支已退役：字段被当作未知键剥离，body 里只剩它时不产生任何关联资产字段，
    // 调用方必须改发新拼写 `associatedAssetsIds`。
    const parsed = PatchBody.safeParse({ associateAssetsIds: ["ast_a"] });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect("associateAssetsIds" in parsed.data).toBe(false);
      expect("associatedAssetsIds" in parsed.data).toBe(false);
    }
  });
});
