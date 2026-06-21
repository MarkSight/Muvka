import { describe, expect, it } from "vitest";
import { formatStoryboardStreamItem } from "./storyboardStreamPreview";

describe("formatStoryboardStreamItem", () => {
  it("uses scene/order and shot content for structured storyboard rows", () => {
    expect(
      formatStoryboardStreamItem({ sceneNo: "2", order: 3, visualPrompt: "lantern close-up" }, 0),
    ).toEqual({ title: "2-4", body: "lantern close-up" });
  });

  it("falls back through available row text fields", () => {
    expect(formatStoryboardStreamItem({ subtitle: "quiet line" }, 1)).toEqual({
      title: "#2",
      body: "quiet line",
    });
  });
});
