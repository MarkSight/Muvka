import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { STORYBOARD_COLUMNS, classifyStoryboardHeader } from "@markartland/shared";
import { describe, expect, it } from "vitest";

/**
 * Drift guard: the storyboard-table skill authors a Markdown table whose headers
 * the server parser classifies via the shared STORYBOARD_COLUMNS manifest. If a
 * skill author renames a header to something the manifest no longer recognizes,
 * that column silently drops at parse time. This test fails first instead.
 */
function skillHeaderCells(): string[] {
  const skill = readFileSync(
    fileURLToPath(new URL("../../library/execution/storyboard-table/SKILL.md", import.meta.url)),
    "utf8",
  );
  const headerLine = skill
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.startsWith("|") && line.includes("画面描述"));
  if (!headerLine) throw new Error("storyboard-table skill is missing its shot-table header row");
  return headerLine
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

describe("storyboard-table skill header parity", () => {
  it("classifies every documented header to a known column", () => {
    for (const header of skillHeaderCells()) {
      expect(classifyStoryboardHeader(header), `header "${header}" must map to a column`).not.toBe(
        null,
      );
    }
  });

  it("covers every column the parser can extract", () => {
    const documented = new Set(
      skillHeaderCells()
        .map(classifyStoryboardHeader)
        .filter((key): key is NonNullable<typeof key> => key !== null),
    );
    for (const col of STORYBOARD_COLUMNS) {
      expect(documented.has(col.key), `skill table is missing a "${col.key}" column`).toBe(true);
    }
  });
});
