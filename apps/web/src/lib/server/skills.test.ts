import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { userSkillsDir } from "./skills";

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
});
