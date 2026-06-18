import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const source = readFileSync(join(__dirname, "page.tsx"), "utf8");

describe("skill tree layout contract", () => {
  it("keeps the existing compact row density", () => {
    expect(source).toContain('data-skill-tree-row="true"');
    expect(source).toContain("space-y-0.5");
    expect(source).toContain("px-2 py-1.5");
  });

  it("fits arrows and checkboxes inside the current row box", () => {
    expect(source).toContain("h-3 w-3 shrink-0");
    expect(source).toContain('data-skill-toggle="true"');
    expect(source).toContain('className="m-0 h-3 w-3 shrink-0"');
  });

  it("does not render the enable control in the detail panel", () => {
    const detailHeader = source.slice(
      source.indexOf('{selectedSkill ? ('),
      source.indexOf("<SkillMetadata"),
    );
    expect(detailHeader).not.toContain("type=\"checkbox\"");
    expect(detailHeader).not.toContain("{t.enabled}");
  });
});
