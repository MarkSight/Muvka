import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  buildChapterLengthInstruction,
  isChapterLengthOutsideTarget,
  parseJsonArrayWithSchema,
  parseJsonObjectWithSchema,
} from "./novelGeneration";

const ChapterOutlineSchema = z.array(
  z.object({ title: z.string().min(1), outline: z.string().min(1) }),
);

describe("novel generation helpers", () => {
  it("parses fenced JSON arrays through a zod schema", () => {
    const rows = parseJsonArrayWithSchema(
      "```json\n[{\"title\":\"Start\",\"outline\":\"Wake up.\"}]\n```",
      ChapterOutlineSchema,
      "chapter outline",
    );

    expect(rows[0]?.title).toBe("Start");
  });

  it("reports schema paths when JSON shape is invalid", () => {
    expect(() =>
      parseJsonObjectWithSchema(
        "{\"genre\":\"urban\",\"characters\":[{\"name\":\"Wang\"}]}",
        ChapterOutlineSchema,
        "chapter outline",
      ),
    ).toThrow(/chapter outline schema mismatch/);
  });

  it("calculates target word range and detects oversized chapters", () => {
    expect(buildChapterLengthInstruction(2500)).toContain("2200-2800");
    expect(isChapterLengthOutsideTarget("x".repeat(4500), 2500)).toBe(true);
    expect(isChapterLengthOutsideTarget("x".repeat(2500), 2500)).toBe(false);
  });
});
