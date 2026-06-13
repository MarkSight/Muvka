import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FileSkillSource, parseSkillFile } from "../loader.js";

const SAMPLE = `---
name: test-skill
description: A test skill
execution: subagent
---

# Instructions

Do the thing.`;

describe("parseSkillFile", () => {
  it("parses frontmatter and body", () => {
    const skill = parseSkillFile(SAMPLE, "/x/SKILL.md");
    expect(skill.name).toBe("test-skill");
    expect(skill.execution).toBe("subagent");
    expect(skill.enabled).toBe(true);
    expect(skill.instructions).toContain("Do the thing.");
    expect(skill.md5).toHaveLength(32);
  });

  it("rejects files without frontmatter", () => {
    expect(() => parseSkillFile("no frontmatter", "/x/SKILL.md")).toThrow();
  });
});

describe("FileSkillSource", () => {
  it("loads skills from directories and supports enable/disable", () => {
    const root = mkdtempSync(join(tmpdir(), "mal-skills-"));
    mkdirSync(join(root, "test-skill"));
    writeFileSync(join(root, "test-skill", "SKILL.md"), SAMPLE);

    const source = new FileSkillSource([root]);
    expect(source.find("test-skill")?.description).toBe("A test skill");
    expect(source.index()).toEqual([{ name: "test-skill", description: "A test skill" }]);

    source.setEnabled("test-skill", false);
    expect(source.find("test-skill")?.enabled).toBe(false);
    expect(source.index()).toEqual([]);
  });

  it("loads the builtin library", () => {
    const source = new FileSkillSource([join(__dirname, "..", "..", "library")]);
    const names = source.all().map((s) => s.name);
    expect(names).toContain("story-skeleton");
    expect(names).toContain("video-prompt");
    expect(names.length).toBeGreaterThanOrEqual(10);
  });
});
