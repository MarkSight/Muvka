import { describe, expect, it } from "vitest";
import {
  ChapterEventSchema,
  ChapterMemoryDeltaSchema,
  ChapterOutlineSchema,
  NovelSetupSchema,
  StoryBibleSchema,
} from "../novel.js";

describe("novel generation schemas", () => {
  it("accepts a complete story bible and rejects malformed characters", () => {
    const valid = {
      genre: "urban",
      premise: "A cook wakes in the future.",
      theme: "Ordinary craft survives catastrophe.",
      world: "2077 city",
      lore: "collapse",
      powerSystem: "none",
      factions: ["neighbors"],
      characters: [{ name: "Wang", role: "lead", bio: "cook", arc: "learns trust" }],
      conflict: "food shortage",
      mainPlot: "wake -> gather -> rebuild",
      characterArcs: ["Wang learns trust"],
      synopsis: "Wang rebuilds a kitchen in the future.",
      styleNotes: "plain and tense",
    };

    expect(StoryBibleSchema.parse(valid).characters[0]?.name).toBe("Wang");
    expect(StoryBibleSchema.safeParse({ ...valid, characters: [{ name: "Wang" }] }).success).toBe(
      false,
    );
  });

  it("requires chapter outlines and chapter events to carry usable fields", () => {
    expect(
      ChapterOutlineSchema.parse([{ title: "Start", outline: "The lead wakes." }]),
    ).toHaveLength(1);
    expect(ChapterOutlineSchema.safeParse([{ title: "Start" }]).success).toBe(false);

    expect(
      ChapterEventSchema.parse({
        characters: ["Wang"],
        coreEvent: "Wang wakes up.",
        mainPlotRelevance: 10,
        informationDensity: 8,
        estimatedDurationSec: 30,
        emotionalIntensity: 6,
        adaptationValue: 10,
        notes: "",
      }).coreEvent,
    ).toBe("Wang wakes up.");
  });

  it("normalizes loose setup and memory delta values", () => {
    expect(NovelSetupSchema.parse({ chapterTargetWords: 2500 }).chapterTargetWords).toBe(2500);
    expect(NovelSetupSchema.parse({ targetChapters: null }).targetChapters).toBeNull();
    expect(NovelSetupSchema.safeParse({ targetChapters: 0 }).success).toBe(false);
    expect(
      ChapterMemoryDeltaSchema.parse({ summary: "A", openThreads: ["B"] }).openThreads,
    ).toEqual(["B"]);
  });
});
