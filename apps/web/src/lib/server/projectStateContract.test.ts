import { describe, expect, it } from "vitest";
import {
  type EpisodeSummaryInput,
  STRATEGY_EMBEDDED_NOTE,
  strategyFallback,
  summarizeEpisodeRows,
} from "./projectStateContract.js";

function row(over: Partial<EpisodeSummaryInput>): EpisodeSummaryInput {
  return {
    id: "sep_1",
    episode: 1,
    name: "EP1",
    extractState: "idle",
    version: 0,
    updatedAt: 0,
    content: "",
    ...over,
  };
}

describe("summarizeEpisodeRows", () => {
  it("reports created-but-empty episodes as hasContent:false even when extractState is set", () => {
    // The exact ses_d8b66a1d… trap: episode exists, extractState idle, no body.
    const [s] = summarizeEpisodeRows([row({ extractState: "idle", content: "" })]);
    expect(s?.hasContent).toBe(false);
    expect(s?.contentChars).toBe(0);
  });

  it("reports written episodes as hasContent:true regardless of extractState", () => {
    const [s] = summarizeEpisodeRows([
      row({ extractState: "idle", content: "<scriptItem>正文…</scriptItem>" }),
    ]);
    expect(s?.hasContent).toBe(true);
    expect(s?.contentChars).toBeGreaterThan(0);
  });

  it("treats whitespace-only content as empty", () => {
    const [s] = summarizeEpisodeRows([row({ content: "   \n\t " })]);
    expect(s?.hasContent).toBe(false);
  });

  it("never leaks the raw content blob into the summary", () => {
    const [s] = summarizeEpisodeRows([row({ content: "huge body" })]);
    expect(s).not.toHaveProperty("content");
  });
});

describe("strategyFallback", () => {
  it("points an empty strategy read at the skeleton when a skeleton exists", () => {
    expect(strategyFallback(true)).toEqual({ value: null, note: STRATEGY_EMBEDDED_NOTE });
  });

  it("returns null when nothing exists (caller keeps its empty result)", () => {
    expect(strategyFallback(false)).toBeNull();
  });
});
