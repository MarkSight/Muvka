import type { SkillSource } from "@markartland/agent";
import { describe, expect, it } from "vitest";
import { scopedSkillSource } from "./skills";

function fakeSource(): SkillSource {
  const skills = ["story-skeleton", "production-skills", "art-skills"];
  return {
    find: (name) =>
      skills.includes(name)
        ? {
            name,
            description: name,
            execution: "inject" as const,
            instructions: "",
            enabled: true,
            version: 1,
          }
        : undefined,
    index: () => skills.map((name) => ({ name, description: name })),
    readResource: async (name, path) =>
      skills.includes(name) ? { skill: name, path, content: "x" } : undefined,
  };
}

describe("scopedSkillSource (D8)", () => {
  it("returns the SAME object for an empty allowlist — frozen prompt stays byte-for-byte (P3)", () => {
    const source = fakeSource();
    expect(scopedSkillSource(source, [])).toBe(source);
  });

  it("restricts find/index to the allowlist", () => {
    const scoped = scopedSkillSource(fakeSource(), ["production-skills"]);
    expect(scoped.index().map((entry) => entry.name)).toEqual(["production-skills"]);
    expect(scoped.find("production-skills")?.name).toBe("production-skills");
    expect(scoped.find("story-skeleton")).toBeUndefined();
  });

  it("tolerates allowlisted skills that no longer exist (deleted after save)", () => {
    const scoped = scopedSkillSource(fakeSource(), ["production-skills", "deleted-skill"]);
    expect(scoped.index().map((entry) => entry.name)).toEqual(["production-skills"]);
    expect(scoped.find("deleted-skill")).toBeUndefined();
  });

  it("gates readResource by the allowlist", async () => {
    const scoped = scopedSkillSource(fakeSource(), ["art-skills"]);
    await expect(scoped.readResource?.("art-skills", "references/a.md")).resolves.toMatchObject({
      skill: "art-skills",
    });
    await expect(
      scoped.readResource?.("story-skeleton", "references/a.md"),
    ).resolves.toBeUndefined();
  });
});
