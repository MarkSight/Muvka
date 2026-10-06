import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DICTIONARIES } from "../../lib/i18n/dictionaries";
import ProjectsPage from "./page";

const {
  getProjectCreateDefaults,
  projectGenreLabel,
  showHeaderNewProject,
  projectEpisodeCountLabel,
  templateGraphSizeLabel,
} = ProjectsPage;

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

describe("project card episode count unit (F-093)", () => {
  it("renders a counted phrase instead of number + unit-name", () => {
    expect(projectEpisodeCountLabel(20, DICTIONARIES.en)).toBe("20 episodes");
    expect(projectEpisodeCountLabel(20, DICTIONARIES.zh)).toBe("20 集");
    expect(projectEpisodeCountLabel(20, DICTIONARIES.ja)).toBe("20 話");
  });
});

describe("template card graph size (F-093)", () => {
  it("is localized in every dictionary", () => {
    expect(templateGraphSizeLabel(12, 8, DICTIONARIES.zh)).toBe("12 个对象 · 8 个节点");
    expect(templateGraphSizeLabel(12, 8, DICTIONARIES.ja)).toBe("12 オブジェクト · 8 ノード");
    expect(templateGraphSizeLabel(12, 8, DICTIONARIES.en)).toBe("12 objects · 8 nodes");
  });

  it("no longer hardcodes the English words in the card", () => {
    const source = readFileSync(join(__dirname, "page.tsx"), "utf8");
    expect(source).not.toContain("objects ·");
  });
});

describe("narrow-screen header button (F-093)", () => {
  it("collapses the header New project label on narrow viewports but keeps an aria-label", () => {
    const source = readFileSync(join(__dirname, "page.tsx"), "utf8");
    const start = source.indexOf("showHeaderNewProject(projects.data");
    const block = source.slice(start, start + 900);
    expect(block).toContain("aria-label={t.newProject}");
    expect(block).toContain("hidden sm:inline");
  });
});

describe("narrow-screen header overflow (F-103)", () => {
  it("collapses the back-to-creation link to an icon below sm so the header fits 390px", () => {
    const source = readFileSync(join(__dirname, "page.tsx"), "utf8");
    const start = source.indexOf("D-001：项目列表不再是应用入口");
    const block = source.slice(start, source.indexOf("t.logout", start));
    expect(block).toContain("aria-label={t.creationHomeBackToCreate}");
    expect(block).toContain("<Home");
    expect(block).toContain("hidden sm:inline");
  });
});
