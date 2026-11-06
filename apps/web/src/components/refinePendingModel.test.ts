import { describe, expect, it } from "vitest";
import { selectPendingRefinements } from "./refinePendingModel";

const task = (over: Record<string, unknown>) => ({
  id: "t",
  type: "image_refinement",
  state: "running",
  relatedObject: { kind: "storyboard", id: "s1" },
  ...over,
});

describe("进行中精修占位", () => {
  const target = { kind: "storyboard", id: "s1" };

  it("只取本目标的精修与宫格切分活动任务，按创建时间最新在前", () => {
    const tasks = [
      task({ id: "a", state: "pending", createdAt: 1 }),
      task({ id: "b", type: "image_grid_split", createdAt: 3 }),
      task({ id: "c", state: "succeeded" }),
      task({ id: "d", relatedObject: { kind: "storyboard", id: "s2" } }),
      task({ id: "e", type: "image_generation" }),
      task({ id: "f", relatedObject: null }),
    ];
    expect(selectPendingRefinements(tasks, target)).toEqual([
      { taskId: "b", type: "image_grid_split", state: "running" },
      { taskId: "a", type: "image_refinement", state: "queued" },
    ]);
  });

  it("没有任务或任务终态时没有占位", () => {
    expect(selectPendingRefinements(undefined, target)).toEqual([]);
    expect(selectPendingRefinements([task({ state: "failed" })], target)).toEqual([]);
  });
});
