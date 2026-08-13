import { describe, expect, it } from "vitest";
import { resolveMentionFeedback } from "./mentionResolutionFeedback";

const entities = [
  { id: "asset_hero", name: "Hero", aliases: ["protagonist"] },
  { id: "asset_village", name: "Village", aliases: [] },
];

describe("resolveMentionFeedback", () => {
  it("returns no feedback for empty text or a lone @", () => {
    expect(resolveMentionFeedback("", entities)).toEqual({ recognized: [], unrecognized: [] });
    expect(resolveMentionFeedback("draft @", entities)).toEqual({
      recognized: [],
      unrecognized: [],
    });
  });

  it("classifies names and aliases with source offsets", () => {
    expect(resolveMentionFeedback("Use @Hero and @protagonist", entities)).toEqual({
      recognized: [
        { start: 4, end: 9, entityId: "asset_hero", label: "Hero" },
        { start: 14, end: 26, entityId: "asset_hero", label: "protagonist" },
      ],
      unrecognized: [],
    });
  });

  it("keeps unresolved mentions visible and preserves multiple occurrences", () => {
    expect(resolveMentionFeedback("@Hero @missing @Village", entities)).toEqual({
      recognized: [
        { start: 0, end: 5, entityId: "asset_hero", label: "Hero" },
        { start: 15, end: 23, entityId: "asset_village", label: "Village" },
      ],
      unrecognized: [{ start: 6, end: 14, text: "@missing" }],
    });
  });

  it("understands the serialized asset token used by MentionTextarea", () => {
    expect(resolveMentionFeedback("Use @[asset:Hero]", entities)).toEqual({
      recognized: [{ start: 4, end: 17, entityId: "asset_hero", label: "Hero" }],
      unrecognized: [],
    });
  });

  it("is case-insensitive and does not treat embedded @ characters as mentions", () => {
    expect(resolveMentionFeedback("email@example.com @VILLAGE", entities)).toEqual({
      recognized: [{ start: 18, end: 26, entityId: "asset_village", label: "VILLAGE" }],
      unrecognized: [],
    });
  });
});
