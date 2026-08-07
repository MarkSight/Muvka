import { describe, expect, it } from "vitest";
import { appendClipPlanRows, parseClipPlanRows } from "./promoClipPlan";

const recipe = (id: string, title: string) => ({
  id,
  title,
  narrativeStyleId: "teaser",
  sceneStyleId: "cinematic",
  hookType: "mystery",
  durationSec: 15,
  aspects: ["16:9" as const],
  castAssetIds: [],
  sceneAssetIds: [],
  newSettingNote: "",
  cta: "Play now",
  status: "draft" as const,
});

describe("promo clip plan append contract", () => {
  it("keeps existing rows and renames duplicate ids/titles after one retry", () => {
    const existing = [recipe("clip-1", "The gate opens")];
    const appended = appendClipPlanRows(existing, [recipe("clip-1", "The gate opens")]);
    expect(appended).toHaveLength(2);
    expect(appended[0]).toEqual(existing[0]);
    expect(appended[1]).toMatchObject({ id: "clip-1-copy-2", title: "The gate opens (2)" });
  });

  it("reads only schema-valid rows from an arbitrary structured workspace", () => {
    expect(parseClipPlanRows({ rows: [recipe("clip-1", "Valid"), { title: "invalid" }] })).toEqual([
      recipe("clip-1", "Valid"),
    ]);
  });
});
