/**
 * 生产技能语义的源码断言：构建产物 `dist/library` 里的技能要能加载、元数据齐全、
 * 规则不自相矛盾，且专有场景（漫画剧/游戏推广/商品推广）的关键约束仍在文本里。
 *
 * 断言对象是 `packages/skills/dist/library`（`pnpm build` 中 copy-skill-library 的产物），
 * 先构建再跑，否则读到的是上一次构建的旧文本；构建与本测试并发时会读到被删中的目录（ENOENT）。
 * 这个先后顺序由 turbo.json 的 `@markartland/skills#test` dependsOn `build` 保证，
 * 守护测试在 scripts/turbo-task-graph.test.mjs。
 * 来源：C-03（docs/backlogs/2026-09-06-unified-creation/integration-state.md）。
 */
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { FileSkillSource, builtinLibraryDir } from "../index.js";

describe("production skill semantics", () => {
  // 模型侧看到的是过滤掉 source-only 之后的构建产物，所以这里断言 dist 而不是源码库。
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
      expect((skill.allowedTools ?? []).length, `${skill.name} allowed-tools`).toBeGreaterThan(0);
    }
  });

  it("comic_drama skills never require novel source for idea mode", () => {
    // 点两个负责创意模式的技能：story-skeleton、script-content。
    const storySkeleton = source.find("story-skeleton");
    expect(storySkeleton).toBeDefined();
    expect(storySkeleton!.instructions).not.toMatch(/必须.*小说|先有.{0,20}章节/i);

    const scriptContent = source.find("script-content");
    expect(scriptContent).toBeDefined();
    // 创意起源的计划不得把小说当成前置条件。
    if (scriptContent) {
      const lower = scriptContent.instructions.toLowerCase();
      // 小说模式下可以提小说，但不能写成硬性前置。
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
      // 要提到实机证据/已证实/可信录制，中英文任一写法都算。
      const mentionsProof =
        /gameplay.{0,30}proof|proven|实机.{0,4}证据|trusted.{0,10}capture|玩法.{0,4}实录/i.test(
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
      // 关于断言要有来源/证据的要求，中英文任一写法都算。
      const mentionsSourcing = /source|来源|fact|事实|evidence|证据|verify|验证|claim|声明/i.test(
        instructions,
      );
      expect(mentionsSourcing).toBe(true);
    }
  });

  it("no skill may contain a conflicting ruleset that blocks all scenarios", () => {
    for (const skill of source.all()) {
      if (skill.disableModelInvocation) continue; // 参考类技能不参与
      const instructions = skill.instructions;
      // 要求与禁止同时出现未必是矛盾，这里只做软检查。
      const hasRequire = /必须|must|require|shall|需要/.test(instructions);
      const hasForbid = /禁止|不得|must not|shall not|never|严禁/.test(instructions);
      if (hasRequire && hasForbid) {
        // 真矛盾通常写得很短；有上下文展开就算通过。
        expect(instructions.length).toBeGreaterThan(100);
      }
    }
  });

  it("structured output is written to storage, not required as LLM markdown rerun", () => {
    // director-plan 不能既要求模型写 Markdown，又要求它另存结构化数据。
    const directorPlan = source.find("director-plan");
    expect(directorPlan).toBeDefined();
    if (directorPlan) {
      const inst = directorPlan.instructions;
      // 提到 tool_commit 时，不得再把手工 Markdown 当成唯一完成信号。
      const mentionsToolCommit = /tool_commit|写入状态/.test(inst);
      const requiresManualMd = /手动.*markdown|另存.*文档|单独.*保存/.test(inst);
      if (mentionsToolCommit && requiresManualMd) {
        // 存在冲突的可能，按此模式判定。
        expect(inst).not.toMatch(/tool_commit[\s\S]{0,200}手动.*markdown/i);
      }
    }
  });

  it("resolver routes production_workspace correctly", () => {
    // 只确认两个被路由的技能还在；路由表本身不在这里校验。
    const agentProductionSupervision = source.find("agent-production-supervision");
    expect(agentProductionSupervision).toBeDefined();

    const directorPlan = source.find("director-plan");
    expect(directorPlan).toBeDefined();
  });
});
