import { describe, expect, it } from "vitest";
import {
  type EpisodeSummaryInput,
  STRATEGY_EMBEDDED_NOTE,
  TASK_CONTEXT_RECENT_TERMINAL_CAP,
  type TaskRowForContextCap,
  capTaskRowsForAgentContext,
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

describe("capTaskRowsForAgentContext", () => {
  function task(over: Partial<TaskRowForContextCap> & { id: string }): TaskRowForContextCap & {
    id: string;
  } {
    return { state: "succeeded", createdAt: 0, ...over };
  }

  it("keeps every row when total is within the cap (no behavior change for normal projects)", () => {
    const rows = [
      task({ id: "a", state: "succeeded", createdAt: 1 }),
      task({ id: "b", state: "pending", createdAt: 2 }),
      task({ id: "c", state: "failed", createdAt: 3 }),
    ];
    expect(capTaskRowsForAgentContext(rows)).toEqual(rows);
  });

  it("always keeps every pending/running task regardless of age", () => {
    const oldActive = task({ id: "old-active", state: "running", createdAt: 0 });
    const manyOldTerminal = Array.from({ length: TASK_CONTEXT_RECENT_TERMINAL_CAP + 10 }, (_, i) =>
      task({ id: `terminal-${i}`, state: "succeeded", createdAt: 1000 + i }),
    );
    const result = capTaskRowsForAgentContext([oldActive, ...manyOldTerminal]);
    expect(result.some((r) => r.id === "old-active")).toBe(true);
  });

  it("drops terminal tasks beyond the recent cap, keeping the most recently created ones", () => {
    const manyOldTerminal = Array.from({ length: TASK_CONTEXT_RECENT_TERMINAL_CAP + 10 }, (_, i) =>
      task({ id: `terminal-${i}`, state: "succeeded", createdAt: i }),
    );
    const result = capTaskRowsForAgentContext(manyOldTerminal);
    expect(result).toHaveLength(TASK_CONTEXT_RECENT_TERMINAL_CAP);
    // the oldest ones (lowest createdAt) are the ones dropped
    expect(result.some((r) => r.id === "terminal-0")).toBe(false);
    expect(result.some((r) => r.id === `terminal-${TASK_CONTEXT_RECENT_TERMINAL_CAP + 9}`)).toBe(
      true,
    );
  });

  it("returns rows sorted by createdAt ascending", () => {
    const rows = [
      task({ id: "c", state: "pending", createdAt: 3 }),
      task({ id: "a", state: "succeeded", createdAt: 1 }),
      task({ id: "b", state: "running", createdAt: 2 }),
    ];
    expect(capTaskRowsForAgentContext(rows).map((r) => r.id)).toEqual(["a", "b", "c"]);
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
