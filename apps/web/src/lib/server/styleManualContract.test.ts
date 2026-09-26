import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { builtinLibraryDir, parseSkillFile } from "@markartland/skills";
import { describe, expect, it } from "vitest";
import {
  type ArtManualAssetType,
  extractArtManualSection,
  extractNamedStyleSection,
  parseArtStyleAnchors,
  parseArtStyleVideoTags,
  stripAgentScaffolding,
} from "./styleManual";

/**
 * 每个内置 `style-*` 技能包的解析器契约测试（D-013 目录扫描类）。
 *
 * 为何用源码断言而不是运行时断言：要守的是「每个随包发布的技能包都保持解析器认得的结构」这个静态属性，
 * 只能在真实包的文本上跑。解析器遇到不认识的措辞是静默回退（返回整包手册或 null 锚点），运行时没有异常
 * 可以断言，退化只会在生成时表现为「提示词不遵守技能」。
 *
 * 守护的契约：`styleManual.ts` 对每个 `style-*` 包的按类型资产手册、视频风格标签行、模式 B 质量锁锚点
 * 都必须取到聚焦片段，不能退化成整包；负向锚点不得混进正向锚点。
 *
 * 边界：改动 `packages/skills/library/art-skills/style-*` 的标题或表格行时，本测试是回归哨兵。
 * 来源：D-013、D-014。
 */

/** 内置 art-skills 目录；每个 `style-*` 子目录是一个随包发布的风格包。 */
const ART_SKILLS_DIR = join(builtinLibraryDir(), "art-skills");
const TYPES: ArtManualAssetType[] = ["character", "scene", "prop"];

/** 读取全部 `style-*` 包的 `SKILL.md` 并解析出 instructions，供逐包跑解析器。 */
function stylePacks(): { name: string; instructions: string }[] {
  return readdirSync(ART_SKILLS_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.startsWith("style-"))
    .map((e) => {
      const file = join(ART_SKILLS_DIR, e.name, "SKILL.md");
      const skill = parseSkillFile(readFileSync(file, "utf8"), file);
      return { name: e.name, instructions: skill.instructions };
    });
}

describe("style pack parser contract", () => {
  const packs = stylePacks();

  it("ships at least the bundled style packs", () => {
    expect(existsSync(ART_SKILLS_DIR)).toBe(true);
    expect(packs.length).toBeGreaterThanOrEqual(10); // 下限 10 是当前 11 个内置包的保守下界
  });

  for (const pack of packs) {
    describe(pack.name, () => {
      const whole = stripAgentScaffolding(pack.instructions).trim();

      for (const type of TYPES) {
        for (const derivative of [false, true]) {
          const label = `${type}${derivative ? " (derivative)" : ""}`;
          it(`extracts a focused ${label} manual (no whole-pack fallback)`, () => {
            const section = extractArtManualSection(pack.instructions, type, derivative);
            expect(section.length).toBeGreaterThan(0);
            // 静默回退会把清理后的整包原样返回——这里守的就是这个 bug。
            expect(section).not.toBe(whole);
            expect(section.length).toBeLessThan(whole.length);
          });
        }
      }

      it("yields both video visual-style tag rows", () => {
        const tags = parseArtStyleVideoTags(pack.instructions);
        expect(tags.english, "通用多参模式（英文） tag").toBeTruthy();
        expect(tags.seedanceCn, "Seedance 2.0（中文） tag").toBeTruthy();
      });

      it("yields both mode-B quality-lock anchors", () => {
        const anchors = parseArtStyleAnchors(pack.instructions);
        expect(anchors.positive, "模式B（英文）default positive anchor").toBeTruthy();
        expect(anchors.negative, "模式B（英文）negative template").toBeTruthy();
        // 负向行不得混进正向锚点。
        expect(anchors.positive).not.toBe(anchors.negative);
      });

      it("extracts a focused storyboard prompt section without whole-pack fallback", () => {
        const section = extractNamedStyleSection(pack.instructions, [
          "director_storyboard",
          "liveaction_urban_storyboard",
        ]);
        expect(section).toBeTruthy();
        expect(section).not.toBe(whole);
        expect((section ?? "").length).toBeLessThan(whole.length);
      });
    });
  }
});
