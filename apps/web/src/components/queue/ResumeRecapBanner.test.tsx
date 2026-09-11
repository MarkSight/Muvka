import { RESUME_RECAP_CAP, computeRecap } from "@/lib/client/queueResumeRecap";
import type { TaskRow } from "@/lib/client/taskQueueStore";
import { describe, expect, it } from "vitest";
import { resolveTaskHref } from "./ResumeRecapBanner";

function task(id: string, endTime: number, state: TaskRow["state"] = "succeeded"): TaskRow {
  return {
    id,
    projectId: "project-1",
    type: "export",
    relatedObject: null,
    model: null,
    description: id,
    state,
    startTime: endTime - 1,
    endTime,
    failureReason: null,
    retryCount: 0,
    createdAt: endTime - 2,
  };
}

describe("ResumeRecapBanner", () => {
  it("does not show a recap on a first visit", () => {
    expect(computeRecap([task("new", 10)], null)).toEqual({ items: [], overflow: 0 });
  });

  it("includes succeeded, failed, and cancelled terminal tasks after last seen", () => {
    expect(
      computeRecap(
        [task("success", 20), task("failed", 19, "failed"), task("cancelled", 18, "cancelled")],
        10,
      ).items.map((item) => item.id),
    ).toEqual(["success", "failed", "cancelled"]);
  });

  it("excludes tasks at or before the last seen timestamp", () => {
    expect(computeRecap([task("old", 10), task("same", 20)], 20)).toEqual({
      items: [],
      overflow: 0,
    });
  });

  it("sorts newest completions first", () => {
    expect(
      computeRecap([task("old", 11), task("new", 30), task("mid", 20)], 10).items.map(
        (item) => item.id,
      ),
    ).toEqual(["new", "mid", "old"]);
  });

  it("caps the visible list and reports overflow", () => {
    const result = computeRecap(
      Array.from({ length: RESUME_RECAP_CAP + 3 }, (_, index) => task(`task-${index}`, index + 11)),
      0,
    );
    expect(result.items).toHaveLength(RESUME_RECAP_CAP);
    expect(result.overflow).toBe(3);
  });

  it("maps only known related object kinds to existing pages", () => {
    expect(resolveTaskHref("p/1", { kind: "asset", id: "a" })).toBe(
      "/p/p%2F1/assets?objectKind=asset&objectId=a",
    );
    expect(resolveTaskHref("p/1", { kind: "video_track", id: "t" })).toBe(
      "/p/p%2F1/production?objectKind=video_track&objectId=t&focus=videoTrack%3At",
    );
    expect(resolveTaskHref("p/1", { kind: "unknown", id: "x" })).toBe("/p/p%2F1/tasks");
    expect(resolveTaskHref("p/1", null)).toBe("/p/p%2F1/tasks");
  });

  it("deep-links video results to their episode and track", () => {
    expect(
      resolveTaskHref(
        "p/1",
        { kind: "video_track", id: "track-3" },
        {
          scriptEpisodeId: "episode-3",
        },
      ),
    ).toBe(
      "/p/p%2F1/production?objectKind=video_track&objectId=track-3&scriptEpisodeId=episode-3&focus=videoTrack%3Atrack-3",
    );
  });
});
