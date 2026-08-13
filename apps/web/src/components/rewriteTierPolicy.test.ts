import { describe, expect, it } from "vitest";
import {
  SENTENCE_TIER_MAX_CHARS,
  WORD_TIER_MAX_CHARS,
  classifyRewriteScope,
  validateRewriteResult,
} from "./rewriteTierPolicy";

describe("rewrite tier policy", () => {
  it("collapsing a selection returns none", () => {
    expect(classifyRewriteScope("hello", 2, 2)).toBe("none");
  });

  it("classifies a twelve-character local selection as word", () => {
    expect(classifyRewriteScope("abcdefghijkl", 0, WORD_TIER_MAX_CHARS)).toBe("word");
  });

  it("classifies thirteen characters as sentence", () => {
    expect(classifyRewriteScope("abcdefghijklm", 0, 13)).toBe("sentence");
  });

  it("keeps the sentence upper boundary inclusive", () => {
    expect(
      classifyRewriteScope("x".repeat(SENTENCE_TIER_MAX_CHARS), 0, SENTENCE_TIER_MAX_CHARS),
    ).toBe("sentence");
  });

  it("moves the first character over the sentence boundary to paragraph", () => {
    expect(
      classifyRewriteScope("x".repeat(SENTENCE_TIER_MAX_CHARS + 1), 0, SENTENCE_TIER_MAX_CHARS + 1),
    ).toBe("paragraph");
  });

  it("prioritizes a natural paragraph break over length", () => {
    const text = "short\n\nlong";
    expect(classifyRewriteScope(text, 0, text.length)).toBe("paragraph");
  });

  it("clamps negative and oversized selection boundaries", () => {
    expect(classifyRewriteScope("short text", -50, 500)).toBe("word");
  });

  it("normalizes reversed selection boundaries", () => {
    expect(classifyRewriteScope("short text", 10, 0)).toBe("word");
  });

  it("rejects a collapsed result structurally", () => {
    expect(validateRewriteResult("none", "source", "result")).toEqual({
      ok: false,
      reason: "structure",
    });
  });

  it("rejects empty results structurally", () => {
    expect(validateRewriteResult("word", "source", "  ")).toEqual({
      ok: false,
      reason: "structure",
    });
  });

  it("rejects malformed control characters structurally", () => {
    expect(validateRewriteResult("sentence", "source", "bad\u0000result")).toEqual({
      ok: false,
      reason: "structure",
    });
  });

  it("rejects a word result containing a line break as overscope", () => {
    expect(validateRewriteResult("word", "source", "line\nbreak")).toEqual({
      ok: false,
      reason: "overscope",
    });
  });

  it("rejects a sentence result containing a line break as overscope", () => {
    expect(validateRewriteResult("sentence", "source", "sentence\nnext")).toEqual({
      ok: false,
      reason: "overscope",
    });
  });

  it("rejects a result longer than three times its source as overscope", () => {
    expect(validateRewriteResult("sentence", "abc", "abcdefghij")).toEqual({
      ok: false,
      reason: "overscope",
    });
  });

  it("rejects a non-empty result for an empty source as overscope", () => {
    expect(validateRewriteResult("word", "", "new text")).toEqual({
      ok: false,
      reason: "overscope",
    });
  });

  it("accepts a local word rewrite", () => {
    expect(validateRewriteResult("word", "small", "brief")).toEqual({ ok: true });
  });

  it("accepts a paragraph rewrite with paragraph structure", () => {
    expect(validateRewriteResult("paragraph", "first\n\nsecond", "one\n\ntwo")).toEqual({
      ok: true,
    });
  });
});
