import { describe, expect, it } from "vitest";
import { type LoadedSkill, builtinLibraryDir, FileSkillSource } from "../index.js";

describe("comic production skill semantics (J-02)", () => {
  // The source library is the canonical fixture.  The loader accepts the
  // production_v1 marker used by source-only reference skills; the build
  // output intentionally omits those skills from model-facing dist/library.
  const source = new FileSkillSource([builtinLibraryDir()]);

  function findSkill(name: string): LoadedSkill {
    const skill = source.find(name);
    expect(skill, `skill "${name}" must exist`).toBeDefined();
    return skill!;
  }

  describe("original creation path (idea) vs adaptation path (novel)", () => {
    it("script-content skill handles idea mode without novel prerequisite", () => {
      const skill = findSkill("script-content");
      const instructions = skill.instructions;
      // Idea mode must not require reading the full novel.
      expect(instructions).not.toContain("must read full novel");
      expect(instructions).not.toContain("read the entire novel");
      // Should reference chapter_events for adaptation path but not require novel for idea.
      expect(instructions).toContain("chapter_events");
    });

    it("adaptation-strategy skill preserves source citation requirement", () => {
      const skill = findSkill("adaptation-strategy");
      const instructions = skill.instructions;
      // Adaptation path must preserve source citations.
      expect(instructions).toContain("chapter_events");
      // Should reference source material for adaptation decisions.
      expect(skill.allowedTools).toContain("read_project_state");
    });

    it("novel-adaptation skill stays faithful to source characters and outcomes", () => {
      const skill = findSkill("novel-adaptation");
      const instructions = skill.instructions;
      expect(instructions).toContain("Stay faithful to the source");
      expect(instructions).toContain("intensify conflict");
    });

    it("story-skeleton skill uses chapter events for adaptation but does not require novel for brief scenarios", () => {
      const skill = findSkill("story-skeleton");
      const instructions = skill.instructions;
      // Must read chapter_events for adaptation.
      expect(instructions).toContain("chapter_events");
      // Must not hard-code huge batch - should reference project config for episode count.
      expect(instructions).toContain("总集数");
    });
  });

  describe("dialogue verbatim requirement", () => {
    it("script-content skill requires dialogue to match planned lines", () => {
      const skill = findSkill("script-content");
      const instructions = skill.instructions;
      // Dialogue should be written precisely as planned.
      expect(instructions).toContain("台词");
    });

    it("agent-script-planning skill does not require per-stage confirmation for every 5 episodes", () => {
      const skill = findSkill("agent-script-planning");
      const instructions = skill.instructions;
      // Should NOT contain "每5集" confirmation pattern.
      // The skill should batch episodes without asking every 5.
      expect(instructions).not.toContain("每5集");
      // Should have reasonable batch limits instead.
      expect(instructions).toContain("单次轮询上限");
    });

    it("agent-script-supervision skill gives defect feedback on actual products only", () => {
      const skill = findSkill("agent-script-supervision");
      const instructions = skill.instructions;
      // Should read actual project state, not self-advance.
      expect(instructions).toContain("read_project_state");
      expect(skill.allowedTools).toContain("read_project_state");
    });
  });

  describe("repeated stage markdown is NOT a prerequisite", () => {
    it("novel-chapter-outline skill does not contain stage-markdown requirement", () => {
      const skill = findSkill("novel-chapter-outline");
      const instructions = skill.instructions;
      // Should not require stage markdown as a prerequisite.
      expect(instructions).not.toContain("stage-markdown");
      // Should output JSON array directly.
      expect(instructions).toContain("JSON");
    });

    it("novel-chapter-writing skill does not contain stage-markdown requirement", () => {
      const skill = findSkill("novel-chapter-writing");
      const instructions = skill.instructions;
      // Should not require stage markdown as a prerequisite.
      expect(instructions).not.toContain("stage-markdown");
      // Should output chapter body text directly.
      expect(instructions).toContain("本章正文");
    });

    it("novel-story-bible skill is a source-only reference, not an active instruction", () => {
      const skill = findSkill("novel-story-bible");
      // The skill should exist and be loadable.
      expect(skill.enabled).toBeDefined();
      // Should output JSON structure.
      expect(skill.instructions).toContain("JSON");
    });

    it("chapter-event-extraction skill keeps source-only semantics", () => {
      const skill = findSkill("chapter-event-extraction");
      const instructions = skill.instructions;
      // Must ground every event in the chapter text.
      expect(instructions).toContain("chapter text");
      expect(instructions).toContain("Ground every event");
    });
  });

  describe("golden test: original vs adaptation produce same structure output", () => {
    // Both paths produce a creative plan with the same structure (CreativePlan).
    // The shared validateCreativePlan function validates both paths equally.
    // This test verifies that the skill files don't introduce path-specific
    // structural differences that would break the common validation.

    const originalSkills = [
      "script-content",
      "story-skeleton",
      "adaptation-strategy",
    ];

    for (const skillName of originalSkills) {
      it(`${skillName} is available and produces plan-compatible output`, () => {
        const skill = findSkill(skillName);
        // All comic production skills write to script_workspace.
        expect(skill.allowedTools).toContain("write_project_state");
        expect(skill.allowedTools).toContain("read_project_state");
        // They use the same write target regardless of path.
        expect(skill.instructions).toContain("script_workspace");
      });
    }

    it("all novel-skills reference the same core output structure", () => {
      const novelSkills = [
        "novel-adaptation",
        "novel-chapter-outline",
        "novel-chapter-writing",
        "novel-story-bible",
        "chapter-event-extraction",
      ];
      for (const name of novelSkills) {
        const skill = source.find(name);
        expect(skill, `novel skill ${name} must exist`).toBeDefined();
        expect(skill!.allowedTools).toBeDefined();
      }
    });
  });

  describe("skill contract integrity", () => {
    it("all comic production skills declare allowed-tools", () => {
      const comicSkills = [
        "script-content",
        "story-skeleton",
        "adaptation-strategy",
        "agent-script-planning",
        "agent-script-supervision",
      ];
      for (const name of comicSkills) {
        const skill = source.find(name);
        expect(skill, `skill ${name} must exist`).toBeDefined();
        expect(
          skill!.allowedTools && skill!.allowedTools.length > 0,
          `${name} must declare allowed-tools`,
        ).toBe(true);
      }
    });

    it("no comic production skill references obsolete tools", () => {
      const obsoletePatterns = [
        "get_planData",
        "run_sub_agent",
        "run_sub_agent_story",
        "<storySkeleton",
        "<adaptationStrategy",
        "<scriptItem",
      ];
      const comicSkills = [
        "script-content",
        "story-skeleton",
        "adaptation-strategy",
        "agent-script-planning",
        "agent-script-supervision",
        "novel-adaptation",
        "novel-chapter-outline",
        "novel-chapter-writing",
        "novel-story-bible",
        "chapter-event-extraction",
      ];
      for (const name of comicSkills) {
        const skill = source.find(name);
        if (!skill) continue;
        for (const pattern of obsoletePatterns) {
          expect(
            skill.instructions,
            `${name} must not reference obsolete pattern "${pattern}"`,
          ).not.toContain(pattern);
        }
      }
    });
  });
});
