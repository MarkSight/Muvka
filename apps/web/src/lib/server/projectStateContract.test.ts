/**
 * `projectStateContract` 的回归守卫：显式读契约的五条不变量。
 *
 * 守护的契约：
 *   1. `hasContent` 只看正文，`extractState` 是素材抽取的生命周期状态，两者互不推导；
 *   2. 只有空白的正文算没有正文（防「补齐了但只有换行」）；
 *   3. 摘要不得带出正文原文，模型的上下文里不允许塞整篇剧本；
 *   4. 任务行裁剪只裁终态任务，`pending` / `running` 一律保留；终态按 `createdAt` 留最新
 *      `TASK_CONTEXT_RECENT_TERMINAL_CAP` 条，返回结果按 `createdAt` 升序；
 *   5. 策略读取为空时指向 skeleton，而不是让模型据此宣称「改编策略缺失」。
 * 原始失败：模型看到 `extractState: "idle"` 就断言「没有剧本内容」。该事故没有对应 fixlog，
 * 只留下复现标识 `ses_d8b66a1d`。
 */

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
    // 复现 ses_d8b66a1d 那个坑：剧集行已存在、`extractState` 为 idle、正文为空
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
    // 被丢掉的是 createdAt 最小（最旧）的那批终态任务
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
