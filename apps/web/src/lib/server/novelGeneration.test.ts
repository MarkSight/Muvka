import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  buildChapterLengthInstruction,
  chapterOutlineOutputTokenBudget,
  chapterOutputTokenBudget,
  chapterRewriteSourceExcerpt,
  isChapterLengthOutsideTarget,
  memoryDeltaOutputTokenBudget,
  novelStoryBiblePromptStyleIds,
  parseJsonArrayWithSchema,
  parseJsonObjectWithSchema,
  storyBibleOutputTokenBudget,
} from "./novelGeneration";

const ChapterOutlineSchema = z.array(
  z.object({ title: z.string().min(1), outline: z.string().min(1) }),
);

describe("novel generation helpers", () => {
  it("parses fenced JSON arrays through a zod schema", () => {
    const rows = parseJsonArrayWithSchema(
      '```json\n[{"title":"Start","outline":"Wake up."}]\n```',
      ChapterOutlineSchema,
      "chapter outline",
    );

    expect(rows[0]?.title).toBe("Start");
  });

  it("reports schema paths when JSON shape is invalid", () => {
    expect(() =>
      parseJsonObjectWithSchema(
        '{"genre":"urban","characters":[{"name":"Wang"}]}',
        ChapterOutlineSchema,
        "chapter outline",
      ),
    ).toThrow(/chapter outline schema mismatch/);
  });

  it("calculates target word range and detects oversized chapters", () => {
    expect(buildChapterLengthInstruction(2500)).toContain("2200-2800");
    expect(buildChapterLengthInstruction(2500)).toContain("完成本章最后一段后立即停止");
    expect(isChapterLengthOutsideTarget("x".repeat(4500), 2500)).toBe(true);
    expect(isChapterLengthOutsideTarget("x".repeat(2500), 2500)).toBe(false);
  });

  it("derives bounded output budgets from long-text task size", () => {
    expect(chapterOutputTokenBudget(2000)).toBeGreaterThan(2000);
    expect(chapterOutputTokenBudget(2000)).toBeLessThan(7000);
    expect(chapterOutputTokenBudget(100000)).toBe(32768);
    expect(chapterOutlineOutputTokenBudget(200)).toBe(32768);
    expect(memoryDeltaOutputTokenBudget()).toBe(4096);
  });

  it("regression: 故事圣经生成不再设置局部输出 token 上限（20260702-故事圣经生成局部上限与视觉包膨胀.md）", () => {
    expect(storyBibleOutputTokenBudget(5)).toBeUndefined();
    expect(storyBibleOutputTokenBudget(200)).toBeUndefined();
  });

  it("regression: 故事圣经只注入小说叙事包而不注入视觉风格包（20260702-故事圣经生成局部上限与视觉包膨胀.md）", () => {
    expect(novelStoryBiblePromptStyleIds("horror_supernatural")).toEqual([
      "genre-horror-supernatural",
    ]);
    expect(novelStoryBiblePromptStyleIds("horror_supernatural", "novel-custom-style")).toEqual([
      "genre-horror-supernatural",
      "novel-custom-style",
    ]);
    expect(novelStoryBiblePromptStyleIds("realpeople_modern_city")).not.toContain(
      "style-realpeople-modern-city",
    );
  });

  it("bounds oversized rewrite source so a looping draft cannot dominate the repair call", () => {
    const longDraft = `${"开头".repeat(2000)}中间${"结尾".repeat(2000)}`;
    const excerpt = chapterRewriteSourceExcerpt(longDraft, 2000);

    expect(excerpt.length).toBeLessThan(longDraft.length);
    expect(excerpt).toContain("开头");
    expect(excerpt).toContain("结尾");
    expect(excerpt).toContain("请依据本章任务重写而不是续写");
  });
});
