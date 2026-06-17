import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  deleteSkillResource,
  listSkillResources,
  readSkillResource,
  userSkillsDir,
  writeSkillResource,
} from "./skills";

describe("skills storage", () => {
  let root: string;
  let originalDataDir: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "mal-skills-root-"));
    originalDataDir = process.env.MARKARTLAND_DATA_DIR;
    process.env.MARKARTLAND_DATA_DIR = root;
  });

  afterEach(() => {
    if (originalDataDir === undefined) delete process.env.MARKARTLAND_DATA_DIR;
    else process.env.MARKARTLAND_DATA_DIR = originalDataDir;
    rmSync(root, { recursive: true, force: true });
  });

  it("stores user skill files under the current Data Root", () => {
    expect(userSkillsDir()).toBe(join(root, "skills"));
  });

  it("writes package resources under allowed skill resource directories", () => {
    const path = writeSkillResource("custom-skill", "references/schema.md", "# Schema");

    expect(path).toBe(join(root, "skills", "custom-skill", "references", "schema.md"));
    expect(readFileSync(path, "utf8")).toBe("# Schema");
  });

  it("rejects resource writes outside scripts references or assets", () => {
    expect(() => writeSkillResource("custom-skill", "notes.md", "nope")).toThrow(/resource/i);
    expect(() => writeSkillResource("custom-skill", "../escape.md", "nope")).toThrow(/resource/i);
    expect(existsSync(join(root, "escape.md"))).toBe(false);
  });

  it("lists package resources from official resource directories", () => {
    writeSkillResource("custom-skill", "references/schema.md", "# Schema");
    writeSkillResource("custom-skill", "scripts/build.js", "export {};");
    writeSkillResource("custom-skill", "assets/template.txt", "template");

    expect(listSkillResources("custom-skill")).toEqual([
      { kind: "assets", path: "assets/template.txt", size: 8 },
      { kind: "references", path: "references/schema.md", size: 8 },
      { kind: "scripts", path: "scripts/build.js", size: 10 },
    ]);
  });

  it("reads and deletes package resources without allowing traversal", () => {
    writeSkillResource("custom-skill", "references/schema.md", "# Schema");

    expect(readSkillResource("custom-skill", "references/schema.md")).toBe("# Schema");
    expect(() => readSkillResource("custom-skill", "../../secret.txt")).toThrow(/resource/i);
    expect(deleteSkillResource("custom-skill", "references/schema.md")).toBe(true);
    expect(readSkillResource("custom-skill", "references/schema.md")).toBeNull();
    expect(deleteSkillResource("custom-skill", "references/schema.md")).toBe(false);
  });
});
