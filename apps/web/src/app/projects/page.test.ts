import { describe, expect, it } from "vitest";
import { DICTIONARIES } from "../../lib/i18n/dictionaries";
import ProjectsPage from "./page";

const { getProjectCreateDefaults } = ProjectsPage;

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
