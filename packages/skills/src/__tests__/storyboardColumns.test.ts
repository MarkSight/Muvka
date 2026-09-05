import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { STORYBOARD_COLUMNS, classifyStoryboardHeader } from "@markartland/shared";
import { describe, expect, it } from "vitest";

/**
 * Drift guard: the storyboard-table skill authors a human-readable Markdown
 * table whose headers are defined by the shared STORYBOARD_COLUMNS manifest. The
 * structured shot rows now flow through the `write_storyboard_rows` tool, but the
 * Markdown doc the skill still renders must keep using manifest-recognized
 * headers; if a skill author renames one to something unknown, this test fails
 * first instead of silently producing an inconsistent table.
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

  it("runs structured storyboard writes in an isolated subagent", () => {
    const frontmatter =
      readFileSync(
        fileURLToPath(
          new URL("../../library/execution/storyboard-table/SKILL.md", import.meta.url),
        ),
        "utf8",
      ).split("---")[1] ?? "";
    expect(frontmatter).toMatch(/^execution: subagent$/m);
    expect(frontmatter).toMatch(/^completion: tool_commit$/m);
    expect(frontmatter).toMatch(
      /^required-tools: \[write_storyboard_rows, write_project_state\]$/m,
    );
  });
});
