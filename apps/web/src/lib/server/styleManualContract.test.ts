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
 * Per-pack parser CONTRACT. Image/video prompt quality depends on
 * `styleManual.ts` extracting each shipped `style-*` pack's per-type asset
 * manual, video visual-style tags, and mode-B quality-lock anchors. When a
 * pack's authored wording drifts from what a parser expects, the parser
 * silently falls back (whole-pack manual, or null anchors) and the model loses
 * the skill's rules — exactly the "prompts ignore the skill" failure.
 *
 * This test runs every parser against every real pack so any future pack (or
 * heading/row edit) that breaks a parser fails loudly here instead of degrading
 * generation in production.
 */

const ART_SKILLS_DIR = join(builtinLibraryDir(), "art-skills");
const TYPES: ArtManualAssetType[] = ["character", "scene", "prop"];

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
    expect(packs.length).toBeGreaterThanOrEqual(10);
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
            // Silent fallback returns the entire cleaned pack — the bug we guard.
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
        // The negative line must never bleed into the positive anchor.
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
