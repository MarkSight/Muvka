import { describe, expect, it } from "vitest";
import { mergeStreamedRegion, resolveStreamingRegion } from "./markdownEditorStreamingRegion";

describe("resolveStreamingRegion", () => {
  it("keeps an absent target as the existing whole-document region", () => {
    expect(resolveStreamingRegion(100)).toBe("whole");
  });

  it("keeps a target covering the document as whole-document read-only", () => {
    expect(resolveStreamingRegion(100, { start: -10, end: 120 })).toBe("whole");
  });

  it("returns a bounded sub-range for targeted generation", () => {
    expect(resolveStreamingRegion(100, { start: 20, end: 40 })).toEqual({ start: 20, end: 40 });
  });

  it("clamps an out-of-bounds sub-range to the document", () => {
    expect(resolveStreamingRegion(100, { start: -5, end: 120 })).toBe("whole");
    expect(resolveStreamingRegion(100, { start: 110, end: 120 })).toEqual({ start: 100, end: 100 });
  });
});

describe("mergeStreamedRegion", () => {
  it("preserves the existing whole-document behavior", () => {
    expect(mergeStreamedRegion("old", "whole", "generated", "edited")).toEqual({
      merged: "generated",
      overwritten: false,
    });
  });

  it("joins generated text with untouched content outside the target", () => {
    expect(
      mergeStreamedRegion("before old after", { start: 7, end: 10 }, "new", "before old after"),
    ).toEqual({ merged: "before new after", overwritten: false });
  });

  it("retains a user edit outside the target range", () => {
    expect(
      mergeStreamedRegion("before old after", { start: 7, end: 10 }, "new", "changed old after"),
    ).toEqual({ merged: "changed new after", overwritten: false });
  });

  it("replaces an overlapping user edit and reports the overwrite", () => {
    expect(
      mergeStreamedRegion("before old after", { start: 7, end: 10 }, "new", "before own after"),
    ).toEqual({ merged: "before new after", overwritten: true });
  });

  it("reports an edit immediately adjacent to the generated range", () => {
    expect(
      mergeStreamedRegion("before old after", { start: 7, end: 10 }, "new", "before old!after"),
    ).toEqual({ merged: "before new!after", overwritten: true });
  });
});
