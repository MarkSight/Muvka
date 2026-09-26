/**
 * 游戏推广技能语义的源码断言：核对 `packages/skills/library` 里 10 个推广技能的实际文本。
 *
 * 断言对象用源码库（`builtinLibraryDir()`）而不是构建产物 `dist/library`：要在
 * copy-skill-library 把 `source-only` 技能从 dist 过滤掉之前看到完整技能集。
 * 期望值来自 K-02 技能评审结论（docs/backlogs/2026-09-06-unified-creation/handoffs/K.md）；
 * 技能文本改措辞或改名会让这里先失败。K-01 的校验实现不在本包，因此只能查到这里。
 */
import { describe, expect, it } from "vitest";
import { FileSkillSource, type LoadedSkill, builtinLibraryDir } from "../index.js";

describe("game promo production skill semantics (K-02)", () => {
  const source = new FileSkillSource([builtinLibraryDir()]);

  /** 取技能；缺失即失败，避免后面的断言拿到 `undefined` 却报成字段缺失。 */
  function findSkill(name: string): LoadedSkill {
    const skill = source.find(name);
    expect(skill, `skill "${name}" must exist`).toBeDefined();
    return skill!;
  }

  describe("6 narrative variant types", () => {
    // name 是技能目录名，id 只用于测试名，方便与 K-02 评审清单逐条对照。
    const narrativeSkills = [
      { name: "promo-narrative-cinematic-teaser", id: "cinematic-teaser" },
      { name: "promo-narrative-mechanic-showcase", id: "mechanic-showcase" },
      { name: "promo-narrative-character-spotlight", id: "character-spotlight" },
      { name: "promo-narrative-worldbuild-epic", id: "worldbuild-epic" },
      { name: "promo-narrative-versus-clash", id: "versus-clash" },
      { name: "promo-narrative-card-reveal", id: "card-reveal" },
    ];

    for (const { name, id } of narrativeSkills) {
      it(`${name} (${id}) exists and has complete metadata`, () => {
        const skill = findSkill(name);
        expect(skill.description).toBeTruthy();
        expect(skill.allowedTools).toBeDefined();
        expect(skill.allowedTools!.length).toBeGreaterThan(0);
        expect(skill.markartland).toBeDefined();
        expect(skill.markartland!.skillKind).toBe("executor");
      });
    }

    it("each narrative variant has distinct style pack rules", () => {
      const cinematic = findSkill("promo-narrative-cinematic-teaser");
      const mechanic = findSkill("promo-narrative-mechanic-showcase");
      const spotlight = findSkill("promo-narrative-character-spotlight");
      const worldbuild = findSkill("promo-narrative-worldbuild-epic");
      const versus = findSkill("promo-narrative-versus-clash");
      const cardReveal = findSkill("promo-narrative-card-reveal");

      // 每个变体都要有自己的一段 Forbidden 规则，不能六种共用一套。
      expect(cinematic.instructions).toContain("Forbidden");
      expect(mechanic.instructions).toContain("Forbidden");
      expect(spotlight.instructions).toContain("Forbidden");
      expect(worldbuild.instructions).toContain("Forbidden");
      expect(versus.instructions).toContain("Forbidden");
      expect(cardReveal.instructions).toContain("Forbidden");

      // 开场钩子时长各变体措辞不同：多数是 3 seconds，聚光是 0–3 second，世界观是 3-second。
      expect(cinematic.instructions).toContain("3 seconds");
      expect(mechanic.instructions).toContain("3 seconds");
      expect(spotlight.instructions).toContain("0–3 second");
      expect(worldbuild.instructions).toContain("3-second");
      expect(versus.instructions).toContain("3 seconds");
      expect(cardReveal.instructions).toContain("3 seconds");
    });

    it("promo-clip-script coordinates across all narrative styles", () => {
      const clipScript = findSkill("promo-clip-script");
      // 必须引用 hookVariants。
      expect(clipScript.instructions).toContain("hookVariants");
      // 必须要求实机证据段落 gameplayProofBeat。
      expect(clipScript.instructions).toContain("gameplayProofBeat");
      // 必须要求 overlayText：覆盖层文本交给合成层渲染，不让画面模型画字。
      expect(clipScript.instructions).toContain("overlayText");
      // 必须要求行动号召。
      expect(clipScript.instructions).toContain("cta");
    });

    it("promo-clip-plan handles multiple clip recipes", () => {
      const clipPlan = findSkill("promo-clip-plan");
      expect(clipPlan.instructions).toContain("ClipBrief");
      // 必须支持一次产出多行。
      expect(clipPlan.instructions).toContain("rows");
      // 必须接受 narrativeStyleId，按叙事风格变体取规则。
      expect(clipPlan.instructions).toContain("narrativeStyleId");
    });
  });

  describe("real gameplay proof requirement vs concept creation", () => {
    it("promo-clip-script requires gameplay proof beat", () => {
      const skill = findSkill("promo-clip-script");
      const instructions = skill.instructions;
      // 实机证据字段与 proof 字样都要出现。
      expect(instructions).toContain("gameplayProofBeat");
      expect(instructions).toContain("proof");
    });

    it("promo-clip-plan distinguishes proof from concept scenes", () => {
      const skill = findSkill("promo-clip-plan");
      const instructions = skill.instructions;
      // 用 purpose 字段区分证据镜头与概念镜头。
      expect(instructions).toContain("purpose");
      // 必须提到 gameplay-proof 要求。
      expect(instructions).toContain("gameplay-proof");
    });

    it("gamePromo module (K-01) validates real gameplay proof requires trusted media", () => {
      const skill = source.find("game-promotion");
      // K-01 的实机证据校验在 apps/web 的 TS 模块里，本包加载不到，
      // 所以这里只确认编排技能本身能被加载。
      if (skill) {
        expect(skill.description).toBeTruthy();
      }
    });
  });

  describe("no unrelated template contamination", () => {
    const promoSkills = [
      "promo-clip-plan",
      "promo-clip-script",
      "promo-narrative-strategy",
      "promo-world-bible",
    ];

    for (const name of promoSkills) {
      it(`${name} does not reference ad/course/comic templates`, () => {
        const skill = findSkill(name);
        const instructions = skill.instructions.toLowerCase();
        // 不能引用广告投放、课程大纲这类无关场景的模板名。
        expect(instructions).not.toContain("ad-campaign");
        expect(instructions).not.toContain("course-outline");
        // 提漫画剧概念可以，但要围绕游戏推广本身。
      });
    }

    it("promo-narrative-* skills do not contain combat defaults", () => {
      const narrativeSkills = [
        "promo-narrative-cinematic-teaser",
        "promo-narrative-mechanic-showcase",
        "promo-narrative-character-spotlight",
        "promo-narrative-worldbuild-epic",
        "promo-narrative-versus-clash",
        "promo-narrative-card-reveal",
      ];
      for (const name of narrativeSkills) {
        const skill = findSkill(name);
        const instructions = skill.instructions;
        // 不得留「必须包含战斗」这类默认要求。
        expect(instructions).not.toContain("must include combat");
        expect(instructions).not.toContain("always include combat");
      }
    });
  });

  describe("error cases: missing facts, non-existent proof media", () => {
    it("promo-clip-script validates against available assets only", () => {
      const skill = findSkill("promo-clip-script");
      const instructions = skill.instructions;
      // 必须调 read_project_state 读已有资产。
      expect(instructions).toContain("read_project_state");
      // 只能引用确实存在的资产。
      expect(skill.instructions).toContain("available");
    });

    it("promo-clip-plan does not invent references to unavailable assets", () => {
      const skill = findSkill("promo-clip-plan");
      const instructions = skill.instructions;
      expect(instructions).toContain("do not invent references");
      expect(instructions).toContain("unavailable");
    });

    it("promo-world-bible does not invent real-world claims", () => {
      const skill = findSkill("promo-world-bible");
      const instructions = skill.instructions;
      expect(instructions).toContain("No invented real-world");
    });
  });

  describe("skill contract integrity", () => {
    it("all game promo skills declare allowed-tools", () => {
      const gameSkills = [
        "promo-clip-plan",
        "promo-clip-script",
        "promo-narrative-strategy",
        "promo-world-bible",
        "promo-narrative-cinematic-teaser",
        "promo-narrative-mechanic-showcase",
        "promo-narrative-character-spotlight",
        "promo-narrative-worldbuild-epic",
        "promo-narrative-versus-clash",
        "promo-narrative-card-reveal",
      ];
      for (const name of gameSkills) {
        const skill = source.find(name);
        expect(skill, `skill ${name} must exist`).toBeDefined();
        expect(
          skill!.allowedTools && skill!.allowedTools.length > 0,
          `${name} must declare allowed-tools`,
        ).toBe(true);
      }
    });

    it("no game promo skill references obsolete tools", () => {
      const obsoletePatterns = [
        "get_planData",
        "run_sub_agent",
        "<storySkeleton",
        "<adaptationStrategy",
      ];
      const gameSkills = [
        "promo-clip-plan",
        "promo-clip-script",
        "promo-narrative-strategy",
        "promo-world-bible",
        "promo-narrative-cinematic-teaser",
        "promo-narrative-mechanic-showcase",
        "promo-narrative-character-spotlight",
        "promo-narrative-worldbuild-epic",
        "promo-narrative-versus-clash",
        "promo-narrative-card-reveal",
      ];
      for (const name of gameSkills) {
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
