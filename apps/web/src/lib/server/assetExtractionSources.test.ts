import { describe, expect, it } from "vitest";
import { assembleAssetExtractionSources } from "./assetExtractionSources";

describe("asset extraction source assembly", () => {
  it("keeps a new asset at the tail of a long script reachable in later batches", () => {
    const script = `${"前段剧情。".repeat(120)}\n末尾新资产：裂纹怀表。`;
    const result = assembleAssetExtractionSources(
      { episodes: [{ id: "ep-1", episode: 1, name: "第一集", content: script }] },
      { maxChunkChars: 80, maxBatchChars: 160 },
    );
    const scriptChunks = result.chunks.filter((chunk) => chunk.sourceType === "script");
    expect(scriptChunks.map((chunk) => chunk.content).join("")).toBe(script);
    expect(result.batches.at(-1)?.chunks.some((chunk) => chunk.content.includes("裂纹怀表"))).toBe(
      true,
    );
    expect(result.diagnostics.sourceChars).toBe(result.diagnostics.emittedChars);
  });

  it("orders the story bible before character, world, episode and event sources", () => {
    const result = assembleAssetExtractionSources({
      storyBible: { id: "bible", structured: { premise: "列车停在时间尽头" } },
      characterSettings: [{ id: "char", name: "林砚", appearance: "右眼下泪痣" }],
      worldSettings: [{ id: "world", title: "旧站", content: "单侧站台" }],
      episodes: [
        {
          id: "ep-1",
          episode: 1,
          name: "第一集",
          structured: { locations: ["旧站"] },
          content: "林砚进入旧站。",
        },
      ],
      events: [
        { id: "event", chapterTitle: "第一章", order: 0, coreEvent: "列车到站", characters: [] },
      ],
    });
    expect(result.chunks.map((chunk) => chunk.sourceType)).toEqual([
      "story_setting",
      "character_setting",
      "world_setting",
      "episode_workspace",
      "script",
      "event_summary",
    ]);
  });

  it("keeps episode sources isolated and reports missing source coverage", () => {
    const result = assembleAssetExtractionSources({
      episodes: [
        { id: "ep-1", episode: 1, name: "白昼", content: "白昼站台。" },
        { id: "ep-2", episode: 2, name: "雨夜", content: "雨夜站台。" },
      ],
    });
    expect(result.diagnostics.episodeNumbers).toEqual([1, 2]);
    expect(result.chunks.filter((chunk) => chunk.episodeNumber === 1)).toHaveLength(1);
    expect(result.chunks.filter((chunk) => chunk.episodeNumber === 2)).toHaveLength(1);
    expect(result.diagnostics.missingSourceTypes).toEqual(
      expect.arrayContaining(["story_setting", "character_setting", "world_setting"]),
    );
  });

  it("splits on Unicode code-point boundaries and produces deterministic hashes", () => {
    const input = {
      episodes: [
        {
          id: "ep-unicode",
          episode: 1,
          name: "Unicode",
          content: "林砚🧭穿过雨幕。乔安🗝️回头。".repeat(20),
        },
      ],
    };
    const first = assembleAssetExtractionSources(input, {
      maxChunkChars: 64,
      maxBatchChars: 128,
      contextChars: 12,
    });
    const second = assembleAssetExtractionSources(input, {
      maxChunkChars: 64,
      maxBatchChars: 128,
      contextChars: 12,
    });
    expect(first).toEqual(second);
    expect(first.chunks.every((chunk) => !chunk.content.includes("�"))).toBe(true);
    expect(first.chunks.map((chunk) => chunk.content).join("")).toBe(input.episodes[0]!.content);
    expect(
      first.chunks.slice(1).every((chunk) => chunk.contextSummary.includes("previous-tail=")),
    ).toBe(true);
  });

  it("uses only event facts and character names in fallback chunks", () => {
    const result = assembleAssetExtractionSources({
      events: [
        {
          id: "event-1",
          chapterTitle: "第一章",
          order: 0,
          coreEvent: "林砚拾起钥匙",
          characters: ["林砚"],
        },
      ],
    });
    expect(result.chunks[0]?.content).toBe("林砚拾起钥匙\ncharacters: 林砚");
    expect(result.diagnostics.sourceCounts.event_summary).toBe(1);
  });
});
