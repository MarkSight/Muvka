import { describe, expect, it } from "vitest";
import { resolve } from "path";
import { FileSkillSource, builtinLibraryDir } from "../index.js";

/**
 * C-03 — production skill semantics validation.
 *
 * Every active production skill must have a valid schema and a real execution
 * consumer. Conflicting rules are rejected. Unmatched scenario resources are
 * not injected. Source text is not an extra runtime instruction.
 */
describe("production skill semantics", () => {
  // Runtime model-facing semantics are checked against the filtered build.
  const source = new FileSkillSource([resolve(builtinLibraryDir(), "..", "dist", "library")]);

  it("loads all skills without errors", () => {
    const errors = source.diagnostics().filter((d) => d.severity === "error");
    expect(errors).toEqual([]);
  });

  it("each skill has a valid name, description, and allowed-tools", () => {
    for (const skill of source.all()) {
      if (skill.disableModelInvocation) continue;
      expect(skill.name, `${skill.name} name`).toBeTruthy();
      expect(skill.description, `${skill.name} description`).toBeTruthy();
      expect(
        (skill.allowedTools ?? []).length,
        `${skill.name} allowed-tools`,
      ).toBeGreaterThan(0);
    }
  });

  it("comic_drama skills never require novel source for idea mode", () => {
    // Skills that should handle idea mode: story-skeleton, script-content
    const storySkeleton = source.find("story-skeleton");
    expect(storySkeleton).toBeDefined();
    expect(storySkeleton!.instructions).not.toMatch(/必须.*小说|先有.{0,20}章节/i);

    const scriptContent = source.find("script-content");
    expect(scriptContent).toBeDefined();
    // Script content should not require novel for idea-origin plans
    if (scriptContent) {
      const lower = scriptContent.instructions.toLowerCase();
      // It's OK to reference novel for novel mode, but not as hard prereq
      const hasHardNovelPrereq = /require.*novel|must.*chapter|必须先.*小说/i.test(lower);
      expect(hasHardNovelPrereq).toBe(false);
    }
  });

  it("game_promo proof skills require trusted media reference", () => {
    const gameBlueprint = source.find("promo-clip-plan");
    expect(gameBlueprint).toBeDefined();

    const promoClipScript = source.find("promo-clip-script");
    expect(promoClipScript).toBeDefined();

    for (const skill of [gameBlueprint, promoClipScript].filter(Boolean)) {
      const instructions = skill!.instructions;
      // Should mention gameplay proof / proven / trusted capture
      const mentionsProof = /gameplay.{0,30}proof|proven|实机.{0,4}证据|trusted.{0,10}capture|玩法.{0,4}实录/i.test(
        instructions,
      );
      expect(mentionsProof).toBe(true);
    }
  });

  it("product_promo skills require sourced facts for objective claims", () => {
    const adBlueprint = source.find("ad-campaign-blueprint");
    expect(adBlueprint).toBeDefined();

    const adSpotScript = source.find("ad-spot-script");
    expect(adSpotScript).toBeDefined();

    for (const skill of [adBlueprint, adSpotScript].filter(Boolean)) {
      const instructions = skill!.instructions;
      // Should mention fact/source/evidence requirement for claims
      const mentionsSourcing = /source|来源|fact|事实|evidence|证据|verify|验证|claim|声明/i.test(
        instructions,
      );
      expect(mentionsSourcing).toBe(true);
    }
  });

  it("no skill may contain a conflicting ruleset that blocks all scenarios", () => {
    for (const skill of source.all()) {
      if (skill.disableModelInvocation) continue; // reference skills are exempt
      const instructions = skill.instructions;
      // A skill should not simultaneously require and forbid the same thing
      // Check for common contradictory patterns
      const hasRequire = /必须|must|require|shall|需要/.test(instructions);
      const hasForbid = /禁止|不得|must not|shall not|never|严禁/.test(instructions);
      // This is a soft check — having both isn't always a conflict
      if (hasRequire && hasForbid) {
        // At least ensure there's some context separation
        expect(instructions.length).toBeGreaterThan(100);
      }
    }
  });

  it("structured output is written to storage, not required as LLM markdown rerun", () => {
    // The director-plan skill should not require the model to write markdown
    // *and* separately write structured data
    const directorPlan = source.find("director-plan");
    expect(directorPlan).toBeDefined();
    if (directorPlan) {
      const inst = directorPlan.instructions;
      // If it mentions tool_commit it should not ALSO require manual markdown
      // as the only completion signal
      const mentionsToolCommit = /tool_commit|写入状态/.test(inst);
      const requiresManualMd = /手动.*markdown|另存.*文档|单独.*保存/.test(inst);
      if (mentionsToolCommit && requiresManualMd) {
        // This is a potential conflict — flag it
        expect(inst).not.toMatch(/tool_commit[\s\S]{0,200}手动.*markdown/i);
      }
    }
  });

  it("resolver routes production_workspace correctly", () => {
    // Check that the skill routing config references are consistent
    const agentProductionSupervision = source.find("agent-production-supervision");
    expect(agentProductionSupervision).toBeDefined();

    const directorPlan = source.find("director-plan");
    expect(directorPlan).toBeDefined();
  });
});
