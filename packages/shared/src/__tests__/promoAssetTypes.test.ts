import { describe, expect, it } from "vitest";
import { AssetType } from "../enums.js";

describe("promo asset types", () => {
  it("accepts the three gameplay promotion asset types", () => {
    expect(AssetType.parse("gameplay_clip")).toBe("gameplay_clip");
    expect(AssetType.parse("card_art")).toBe("card_art");
    expect(AssetType.parse("ui_capture")).toBe("ui_capture");
  });
});
