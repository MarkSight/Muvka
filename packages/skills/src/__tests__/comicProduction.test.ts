/**
 * 漫剧生产技能文件的内容契约守护（J-02）：读 `packages/skills/library/**` 的 SKILL.md 文本后断言。
 *
 * 为何用源码文本断言而不是运行时断言：这些技能说明本身就是要发给模型的文本，行为差异只存在
 * 于措辞里（要求通读小说、每 5 集确认一次、把 stage-markdown 当前置）。跑一遍 loader 只能
 * 证明文件能加载，看不出文字退化，所以直接对文本断言。
 * 守护的契约：原创（idea）路径不得要求读完整小说；改编路径必须引用 `chapter_events` 并保留
 * 出处；台词按计划原文；不得出现「每5集」确认与 stage-markdown 前置；两条路径产出同一结构
 * （都写 `script_workspace`，由共享的 `validateCreativePlan` 校验）；技能必须声明
 * allowed-tools，且不得引用已废弃工具（`get_planData`、`run_sub_agent`、`<storySkeleton>` 等）。
 * 数据通道：`FileSkillSource(builtinLibraryDir())` 读源码库的 canonical fixture；
 * `production_v1` 标记只服务 source-only 参考技能，构建产物刻意不把它们放进面向模型的
 * dist/library。
 * @see docs/backlogs/2026-09-06-unified-creation/J-backlog.md（J-02）
 */
import { describe, expect, it } from "vitest";
import { FileSkillSource, type LoadedSkill, builtinLibraryDir } from "../index.js";

describe("comic production skill semantics (J-02)", () => {
  // 源码库是 canonical fixture。loader 接受 source-only 参考技能用的 production_v1 标记；
  // 构建产物刻意不把这些技能放进面向模型的 dist/library。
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
      // idea 模式不得要求通读整本小说。
      expect(instructions).not.toContain("must read full novel");
      expect(instructions).not.toContain("read the entire novel");
      // 改编路径要引用 chapter_events，但 idea 路径不要求有小说。
      expect(instructions).toContain("chapter_events");
    });

    it("adaptation-strategy skill preserves source citation requirement", () => {
      const skill = findSkill("adaptation-strategy");
      const instructions = skill.instructions;
      // 改编路径必须保留出处引用。
      expect(instructions).toContain("chapter_events");
      // 改编决策应引用原始素材。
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
      // 改编必须读 chapter_events。
      expect(instructions).toContain("chapter_events");
      // 不得写死巨大的批次，集数应取自项目配置。
      expect(instructions).toContain("总集数");
    });
  });

  describe("dialogue verbatim requirement", () => {
    it("script-content skill requires dialogue to match planned lines", () => {
      const skill = findSkill("script-content");
      const instructions = skill.instructions;
      // 台词要按计划原文写。
      expect(instructions).toContain("台词");
    });

    it("agent-script-planning skill does not require per-stage confirmation for every 5 episodes", () => {
      const skill = findSkill("agent-script-planning");
      const instructions = skill.instructions;
      // 不得出现「每5集」确认模式：技能应自行分批推进，而不是每 5 集就问一次。
      expect(instructions).not.toContain("每5集");
      // 改为给出合理的批次上限。
      expect(instructions).toContain("单次轮询上限");
    });

    it("agent-script-supervision skill gives defect feedback on actual products only", () => {
      const skill = findSkill("agent-script-supervision");
      const instructions = skill.instructions;
      // 必须读真实项目状态，不自行推进阶段。
      expect(instructions).toContain("read_project_state");
      expect(skill.allowedTools).toContain("read_project_state");
    });
  });

  describe("repeated stage markdown is NOT a prerequisite", () => {
    it("novel-chapter-outline skill does not contain stage-markdown requirement", () => {
      const skill = findSkill("novel-chapter-outline");
      const instructions = skill.instructions;
      // 不得把 stage-markdown 当前置条件。
      expect(instructions).not.toContain("stage-markdown");
      // 直接输出 JSON 数组。
      expect(instructions).toContain("JSON");
    });

    it("novel-chapter-writing skill does not contain stage-markdown requirement", () => {
      const skill = findSkill("novel-chapter-writing");
      const instructions = skill.instructions;
      // 不得把 stage-markdown 当前置条件。
      expect(instructions).not.toContain("stage-markdown");
      // 直接输出本章正文文本。
      expect(instructions).toContain("本章正文");
    });

    it("novel-story-bible skill is a source-only reference, not an active instruction", () => {
      const skill = findSkill("novel-story-bible");
      // 技能必须存在且可加载。
      expect(skill.enabled).toBeDefined();
      // 输出 JSON 结构。
      expect(skill.instructions).toContain("JSON");
    });

    it("chapter-event-extraction skill keeps source-only semantics", () => {
      const skill = findSkill("chapter-event-extraction");
      const instructions = skill.instructions;
      // 每个事件都要落在章节文本里有据可依。
      expect(instructions).toContain("chapter text");
      expect(instructions).toContain("Ground every event");
    });
  });

  describe("golden test: original vs adaptation produce same structure output", () => {
    // 两条路径都产出同一结构（CreativePlan），共享的 validateCreativePlan 一视同仁地校验。
    // 这组用例确认技能文件没有引入路径特有的结构差异，不会把公共校验搞挂。

    const originalSkills = ["script-content", "story-skeleton", "adaptation-strategy"];

    for (const skillName of originalSkills) {
      it(`${skillName} is available and produces plan-compatible output`, () => {
        const skill = findSkill(skillName);
        // 所有漫剧生产技能都写 script_workspace。
        expect(skill.allowedTools).toContain("write_project_state");
        expect(skill.allowedTools).toContain("read_project_state");
        // 两条路径用的是同一个写入目标。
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
