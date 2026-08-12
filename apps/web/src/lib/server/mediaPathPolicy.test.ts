import { describe, expect, it } from "vitest";
import { isProjectMediaRef, parseSingleByteRangeHeader } from "./mediaPathPolicy";

describe("project media path policy", () => {
  it("allows shared storage and only the current project's uploads", () => {
    expect(isProjectMediaRef("storage/images/render.png", "project-a")).toBe(true);
    expect(isProjectMediaRef("projects/project-a/uploads/input.png", "project-a")).toBe(true);
    expect(isProjectMediaRef("projects/project-b/uploads/input.png", "project-a")).toBe(false);
    expect(isProjectMediaRef("markartland.sqlite", "project-a")).toBe(false);
    expect(isProjectMediaRef("projects/project-a/notes.txt", "project-a")).toBe(false);
  });
});

describe("single byte range parser", () => {
  it("supports normal, open-ended, and suffix ranges", () => {
    expect(parseSingleByteRangeHeader("bytes=10-19", 100)).toEqual({ start: 10, end: 19 });
    expect(parseSingleByteRangeHeader("bytes=90-", 100)).toEqual({ start: 90, end: 99 });
    expect(parseSingleByteRangeHeader("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
    expect(parseSingleByteRangeHeader("bytes=-200", 100)).toEqual({ start: 0, end: 99 });
  });

  it("rejects malformed, multiple, zero, reversed, and unsatisfiable ranges", () => {
    for (const value of [
      "bytes=",
      "bytes=0-1,2-3",
      "bytes=-0",
      "bytes=20-10",
      "bytes=100-",
      "bytes=abc-def",
    ]) {
      expect(parseSingleByteRangeHeader(value, 100)).toBe("invalid");
    }
    expect(parseSingleByteRangeHeader(null, 100)).toBeNull();
  });
});
