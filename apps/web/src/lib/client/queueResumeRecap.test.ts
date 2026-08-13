import { describe, expect, it, vi } from "vitest";
import { computeRecap, lastSeenAtKey, readLastSeenAt, writeLastSeenAt } from "./queueResumeRecap";
import type { TaskRow } from "./taskQueueStore";

function task(id: string, state: TaskRow["state"], endTime: number | null): TaskRow {
  return {
    id,
    projectId: "project-1",
    type: "video_generation",
    relatedObject: null,
    model: null,
    description: id,
    state,
    startTime: null,
    endTime,
    failureReason: null,
    retryCount: 0,
    createdAt: 1,
  };
}

describe("queue resume recap logic", () => {
  it("names last-seen storage per project and treats a first visit as empty", () => {
    expect(lastSeenAtKey("project-1")).toBe("markartland.queueLastSeenAt.project-1");
    expect(computeRecap([task("done", "succeeded", 20)], null)).toEqual({
      items: [],
      overflow: 0,
    });
  });

  it("includes only new terminal tasks after the last seen time", () => {
    const result = computeRecap(
      [
        task("latest", "succeeded", 30),
        task("failed", "failed", 25),
        task("cancelled", "cancelled", 24),
        task("old", "succeeded", 10),
        task("active", "running", null),
      ],
      20,
    );

    expect(result.items.map((row) => row.id)).toEqual(["latest", "failed", "cancelled"]);
    expect(result.overflow).toBe(0);
  });

  it("caps the visible list at twenty and reports the overflow", () => {
    const tasks = Array.from({ length: 21 }, (_, index) =>
      task(`task-${index}`, "succeeded", 100 + index),
    );
    const result = computeRecap(tasks, 0);

    expect(result.items).toHaveLength(20);
    expect(result.items[0]?.id).toBe("task-20");
    expect(result.overflow).toBe(1);
  });

  it("persists and reads timestamps without leaking values across projects", () => {
    const values = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
      },
    });

    writeLastSeenAt("project-1", 123);
    expect(readLastSeenAt("project-1")).toBe(123);
    expect(readLastSeenAt("project-2")).toBeNull();
    vi.unstubAllGlobals();
  });
});
