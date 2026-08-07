import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const source = readFileSync(join(__dirname, "SettingsModal.tsx"), "utf8");

describe("game promo settings skill entry", () => {
  it("links project skills from the game_promo project settings section", () => {
    expect(source).toContain('form.projectType === "game_promo"');
    expect(source).toContain("href={`/p/${projectId}/skills`}");
    expect(source).toContain("t.skills");
  });
});
