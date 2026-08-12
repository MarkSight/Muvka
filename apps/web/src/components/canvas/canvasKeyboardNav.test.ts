import { describe, expect, it } from "vitest";
import { findNearestInDirection } from "./canvasKeyboardNav";

describe("canvas keyboard navigation", () => {
  const points = [
    { id: "center", x: 0, y: 0 },
    { id: "right", x: 10, y: 0 },
    { id: "down", x: 0, y: 12 },
    { id: "left", x: -8, y: 0 },
  ];

  it("chooses the nearest node in the direction cone", () => {
    expect(findNearestInDirection(points[0]!, points, "right")).toBe("right");
    expect(findNearestInDirection(points[0]!, points, "down")).toBe("down");
    expect(findNearestInDirection(points[0]!, points, "left")).toBe("left");
  });

  it("does not move when no candidate is in the direction", () => {
    expect(findNearestInDirection(points[0]!, points, "up")).toBeNull();
  });
});
