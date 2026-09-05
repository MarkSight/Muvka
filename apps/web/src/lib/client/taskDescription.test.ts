import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { describe, expect, it } from "vitest";
import { taskDescription } from "./taskDescription";

const en = DICTIONARIES.en;
const zh = DICTIONARIES.zh;

describe("taskDescription", () => {
  it("renders the payload.desc handle through the active-locale template", () => {
    const task = {
      description: "Generate EP3 episode script",
      payload: { desc: { key: "episode_script", params: { episode: 3 } } },
    };
    expect(taskDescription(en, task)).toBe("Generate EP3 episode script");
    expect(taskDescription(zh, task)).toBe("生成 EP3 分集剧本");
  });

  it("interpolates string params like titles", () => {
    const task = {
      description: "Write chapter 2: 风起",
      payload: { desc: { key: "chapter_writing", params: { index: 2, title: "风起" } } },
    };
    expect(taskDescription(zh, task)).toBe("撰写第 2 章：风起");
    expect(taskDescription(en, task)).toBe("Write chapter 2: 风起");
  });

  it("falls back to the stored description when payload.desc is missing or malformed", () => {
    expect(taskDescription(en, { description: "Legacy text", payload: null })).toBe("Legacy text");
    expect(taskDescription(en, { description: "Legacy text", payload: {} })).toBe("Legacy text");
    expect(
      taskDescription(en, {
        description: "Legacy text",
        payload: { desc: { key: "unknown_key", params: {} } },
      }),
    ).toBe("Legacy text");
    expect(
      taskDescription(en, {
        description: "Legacy text",
        payload: { desc: { key: 42 } },
      }),
    ).toBe("Legacy text");
  });

  it("keeps every desc key produced by task creation covered in all locales", () => {
    const keys = [
      "story_bible",
      "chapter_outline",
      "chapter_outline_extend",
      "chapter_writing",
      "skeleton",
      "strategy",
      "clip_plan_append",
      "episode_script",
      "director_plan",
      "derived_assets",
      "storyboard",
      "prompt_asset",
      "prompt_derived_asset",
      "prompt_storyboard",
      "prompt_video_track",
      "track_video",
      "promo_first_frame",
      "promo_video",
      "promo_composite",
      "promo_gate",
    ];
    for (const key of keys) {
      for (const dict of Object.values(DICTIONARIES)) {
        expect((dict as Record<string, string>)[`taskDesc_${key}`], `taskDesc_${key}`).toBeTruthy();
      }
    }
  });
});
