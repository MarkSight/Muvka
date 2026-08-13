import { describe, expect, it } from "vitest";
import { evaluateSourceAnchor } from "./eventSourceAnchor";

describe("evaluateSourceAnchor", () => {
  it("distinguishes legacy events without an anchor", () => {
    expect(evaluateSourceAnchor("正文", null)).toEqual({ status: "missing" });
  });

  it("accepts an unchanged exact range", () => {
    expect(
      evaluateSourceAnchor("第一段。关键事件发生。", {
        sourceStart: 4,
        sourceEnd: 12,
        sourceQuote: "关键事件发生。",
      }),
    ).toEqual({ status: "valid", start: 4, end: 12 });
  });

  it("reports stale anchors with zero, one, or multiple suggestions", () => {
    expect(
      evaluateSourceAnchor("新的正文", {
        sourceStart: 0,
        sourceEnd: 2,
        sourceQuote: "旧引文",
      }),
    ).toEqual({ status: "stale", matches: 0 });
    expect(
      evaluateSourceAnchor("开头。旧引文。结尾", {
        sourceStart: 0,
        sourceEnd: 3,
        sourceQuote: "旧引文",
      }),
    ).toEqual({ status: "stale", matches: 1, suggestion: { start: 3, end: 6 } });
    expect(
      evaluateSourceAnchor("旧引文；旧引文", {
        sourceStart: 1,
        sourceEnd: 4,
        sourceQuote: "旧引文",
      }),
    ).toEqual({ status: "stale", matches: 2 });
  });
});
