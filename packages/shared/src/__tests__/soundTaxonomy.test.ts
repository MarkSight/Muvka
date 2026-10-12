import { describe, expect, it } from "vitest";
import {
  MUSIC_BUCKET_IDS,
  MUSIC_MOODS,
  SOUND_CATEGORIES,
  SOUND_SILENCE_TEXTS,
  getSoundCategory,
} from "../soundTaxonomy.js";
import { SOUND_EFFECT_CATEGORIES } from "../storyboard.js";

describe("soundTaxonomy 与分镜类别词表同源", () => {
  it("类别集合恰好是 SOUND_EFFECT_CATEGORIES 去掉 other，不多不少", () => {
    expect(SOUND_CATEGORIES.map((c) => c.id)).toEqual(
      SOUND_EFFECT_CATEGORIES.filter((c) => c !== "other"),
    );
  });

  it("层由前缀决定；环境类按床铺、键盘按整镜循环、其余一次性", () => {
    for (const c of SOUND_CATEGORIES) {
      expect(c.layer).toBe(c.id.startsWith("amb.") ? "ambient" : "sfx");
      if (c.layer === "ambient") expect(c.repeat).toBe("bed");
    }
    expect(getSoundCategory("sfx.keyboard_mouse")?.repeat).toBe("loop");
    expect(getSoundCategory("sfx.phone_ui")?.repeat).toBe("one_shot");
  });

  it("other 与未知值没有定义", () => {
    expect(getSoundCategory("other")).toBeUndefined();
    expect(getSoundCategory("nope")).toBeUndefined();
  });

  it("配乐桶包含五种情绪与集尾钩子，静默词表含「静」", () => {
    expect(MUSIC_BUCKET_IDS).toEqual([
      "music.tension_low",
      "music.suspense",
      "music.cold_calm",
      "music.resolve",
      "music.release",
      "music.hook_sting",
    ]);
    expect(MUSIC_MOODS.map((m) => m.id)).not.toContain("music.hook_sting");
    expect(SOUND_SILENCE_TEXTS).toContain("静");
  });
});
