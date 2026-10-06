import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DICTIONARIES } from "../../lib/i18n/dictionaries";
import ProjectsPage from "./page";

const { getProjectCreateDefaults, projectGenreLabel, showHeaderNewProject } = ProjectsPage;

describe("project creation defaults", () => {
  it("uses the five game promo defaults and restores comic drama values", () => {
    expect(getProjectCreateDefaults("game_promo")).toEqual({
      episodeCount: 12,
      episodeDurationSec: 30,
      videoRatio: "16:9",
      aspectSet: ["16:9", "9:16"],
      localeSet: ["zh", "en"],
      promoPurpose: "ua_creative",
    });

    expect(getProjectCreateDefaults("comic_drama")).toEqual({
      episodeCount: 60,
      episodeDurationSec: 90,
      videoRatio: "9:16",
      aspectSet: ["9:16"],
      localeSet: ["en"],
      promoPurpose: "ua_creative",
    });
  });

  it("returns independent selection arrays for each form state", () => {
    const first = getProjectCreateDefaults("game_promo");
    const second = getProjectCreateDefaults("game_promo");

    expect(first.aspectSet).not.toBe(second.aspectSet);
    expect(first.localeSet).not.toBe(second.localeSet);
  });
});

describe("project creation i18n", () => {
  it("defines the game promo form labels and locale labels in every dictionary", () => {
    for (const dictionary of Object.values(DICTIONARIES)) {
      expect(dictionary.promoPlanClipCount).toBeTruthy();
      expect(dictionary.promoDefaultClipDuration).toBeTruthy();
      expect(dictionary.promoDefaultAspectSet).toBeTruthy();
      expect(dictionary.promoDefaultLocales).toBeTruthy();
      expect(dictionary.promoLocale_zh).toBeTruthy();
      expect(dictionary.promoLocale_en).toBeTruthy();
    }
  });

  it("defines the project-search labels (D-008 intent) in every dictionary", () => {
    for (const dictionary of Object.values(DICTIONARIES)) {
      expect(dictionary.projectsSearchPlaceholder).toBeTruthy();
      expect(dictionary.projectsSearchEmpty).toBeTruthy();
    }
  });
});

describe("project card genre label (D-007)", () => {
  const en = DICTIONARIES.en;
  const zh = DICTIONARIES.zh;

  it("localizes known genre ids and falls back to the raw value", () => {
    expect(projectGenreLabel("urban_workplace_drama", en)).toBe("Urban Workplace Drama");
    expect(projectGenreLabel("urban_workplace_drama", zh)).toBe("都市职场");
    expect(projectGenreLabel("custom genre", en)).toBe("custom genre");
    expect(projectGenreLabel("", en)).toBe("—");
  });
});

describe("empty-state entry (D-008)", () => {
  it("hides the header New project button while the list is empty", () => {
    expect(showHeaderNewProject(0)).toBe(false);
    expect(showHeaderNewProject(3)).toBe(true);
    // 列表还没加载出来时保留入口，避免加载期闪烁
    expect(showHeaderNewProject(undefined)).toBe(true);
  });
});

describe("narrow-screen drawer (D-034)", () => {
  it("hosts the sidebar in SidebarDrawer", () => {
    const source = readFileSync(join(__dirname, "page.tsx"), "utf8");
    expect(source).toContain("<SidebarDrawer");
  });
});
