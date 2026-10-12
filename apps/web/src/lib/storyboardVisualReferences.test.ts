import { describe, expect, it } from "vitest";
import { MAX_STORYBOARD_IMAGE_REFERENCES } from "./server/storyboardImageModelRouting";
import {
  MAX_STORYBOARD_VISUAL_REFERENCES,
  orderForStoryboardWrite,
  selectRequiredVisualReferences,
} from "./storyboardVisualReferences";

const item = (assetId: string, type: string | null, ord: number) => ({ assetId, type, ord });

describe("selectRequiredVisualReferences", () => {
  it("shares its limit with image model routing", () => {
    expect(MAX_STORYBOARD_VISUAL_REFERENCES).toBe(MAX_STORYBOARD_IMAGE_REFERENCES);
  });

  it("picks scene and the only character even when old data lists the character first", () => {
    const result = selectRequiredVisualReferences([
      item("c1", "character", 0),
      item("s1", "scene", 2),
      item("p1", "prop", 3),
    ]);
    expect(result.required.map((x) => x.assetId)).toEqual(["s1", "c1"]);
    expect(result.mentions.map((x) => x.assetId)).toEqual(["p1"]);
  });

  it("D-313: two or more characters use the first two character boards and the scene becomes text", () => {
    const result = selectRequiredVisualReferences([
      item("c1", "character", 0),
      item("c2", "character", 1),
      item("s1", "scene", 2),
      item("p1", "prop", 3),
      item("c3", "character", 4),
    ]);
    expect(result.required.map((x) => x.assetId)).toEqual(["c1", "c2"]);
    expect(result.mentions.map((x) => x.assetId)).toEqual(["s1", "p1", "c3"]);
  });

  it("uses two characters without a scene and fills with props without characters", () => {
    expect(
      selectRequiredVisualReferences([
        item("p1", "prop", 0),
        item("c1", "character", 1),
        item("c2", "character", 2),
      ]).required.map((x) => x.assetId),
    ).toEqual(["c1", "c2"]);
    expect(
      selectRequiredVisualReferences([
        item("p1", "prop", 0),
        item("s1", "scene", 1),
        item("p2", "prop", 2),
      ]).required.map((x) => x.assetId),
    ).toEqual(["s1", "p1"]);
  });

  it("falls back to the first two by ord when a type is unknown", () => {
    const result = selectRequiredVisualReferences([
      item("a", "character", 1),
      item("b", null, 0),
      item("c", "scene", 2),
    ]);
    expect(result.required.map((x) => x.assetId)).toEqual(["b", "a"]);
    expect(result.mentions.map((x) => x.assetId)).toEqual(["c"]);
  });
});

describe("orderForStoryboardWrite", () => {
  it("puts scenes first, then characters, then the rest in original order", () => {
    expect(
      orderForStoryboardWrite([
        item("p1", "prop", 0),
        item("c1", "character", 0),
        item("s1", "scene", 0),
        item("c2", "character", 0),
        item("x", null, 0),
      ]).map((x) => x.assetId),
    ).toEqual(["s1", "c1", "c2", "p1", "x"]);
  });
});
