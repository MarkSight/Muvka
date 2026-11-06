/**
 * 术语匹配语义：纯函数，不碰库。覆盖字面量、大小写、整词、受保护区间、不重叠与上下文。
 */
import { describe, expect, it } from "vitest";
import {
  type TermMatchOptions,
  applyTermReplacement,
  findTermMatches,
  isNoopReplacement,
} from "./projectTextMatch";

const exact: TermMatchOptions = { caseSensitive: true, wholeWord: false };

describe("findTermMatches", () => {
  it("literal, case-insensitive and whole-word matching skips mention tokens and never overlaps", () => {
    // 字面量：正则元字符不生效
    expect(findTermMatches("a.c abc a.c", "a.c", exact).map((m) => m.start)).toEqual([0, 8]);

    // 大小写不敏感：长度按原文计算
    const insensitive = findTermMatches("Muvka muvka MUVKA", "muvka", {
      caseSensitive: false,
      wholeWord: false,
    });
    expect(insensitive.map((m) => [m.start, m.end])).toEqual([
      [0, 5],
      [6, 11],
      [12, 17],
    ]);
    expect(findTermMatches("Muvka muvka", "muvka", exact)).toHaveLength(1);

    // 整词：拉丁词两侧不能是字母 / 数字 / 下划线；中文词忽略整词开关
    const whole = { caseSensitive: true, wholeWord: true };
    expect(findTermMatches("cat concat cat_x cat.", "cat", whole).map((m) => m.start)).toEqual([
      0, 17,
    ]);
    expect(findTermMatches("小林和大小林", "小林", whole)).toHaveLength(2);
    // 首尾一端是中文即忽略整词（词首尾含 CJK）
    expect(findTermMatches("ab林 xab林y", "ab林", whole)).toHaveLength(2);

    // 受保护区间：引用 token 整体跳过，包括 token 内含术语的情况
    const protectedText = "林晚 @[asset:林晚] @[chapter:ch_林晚] @[workspace:林晚] 林晚";
    expect(findTermMatches(protectedText, "林晚", exact).map((m) => m.start)).toEqual([
      0,
      protectedText.length - 2,
    ]);
    // 与受保护区间部分重叠的匹配同样丢弃
    expect(findTermMatches("x@[asset:ab]cd", "]c", exact)).toEqual([]);

    // 不重叠：从左到右取
    expect(findTermMatches("aaaa", "aa", exact).map((m) => [m.start, m.end])).toEqual([
      [0, 2],
      [2, 4],
    ]);
    expect(findTermMatches("anything", "", exact)).toEqual([]);
  });

  it("indexes matches in order and gives 40 characters of context on each side", () => {
    const left = "甲".repeat(60);
    const right = "乙".repeat(60);
    const [match] = findTermMatches(`${left}术语${right}`, "术语", exact);
    expect(match?.index).toBe(0);
    expect(match?.before).toBe("甲".repeat(40));
    expect(match?.after).toBe("乙".repeat(40));
    const [short] = findTermMatches("ab术语cd", "术语", exact);
    expect([short?.before, short?.after]).toEqual(["ab", "cd"]);
    // 不把代理对切成两半
    const [emoji] = findTermMatches(`${"😀".repeat(50)}词`, "词", exact);
    expect(emoji?.before).toBe("😀".repeat(40));
  });
});

describe("applyTermReplacement", () => {
  const value = "旧词 一 旧词 二 旧词";
  const matches = findTermMatches(value, "旧词", exact);

  it("replaces all or only the selected indexes and inserts the replacement literally", () => {
    expect(applyTermReplacement(value, matches, "all", "新$&词")).toBe(
      "新$&词 一 新$&词 二 新$&词",
    );
    expect(applyTermReplacement(value, matches, new Set([1]), "新词")).toBe("旧词 一 新词 二 旧词");
    expect(applyTermReplacement(value, matches, new Set(), "新词")).toBe(value);
    expect(applyTermReplacement(value, matches, "all", "")).toBe(" 一  二 ");
  });

  it("treats only identical find and replace strings as a no-op", () => {
    expect(isNoopReplacement("词", "词")).toBe(true);
    expect(isNoopReplacement("ai", "AI")).toBe(false);
    expect(isNoopReplacement("词", "")).toBe(false);
  });
});
