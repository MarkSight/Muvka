import { afterEach, describe, expect, it, vi } from "vitest";
import {
  activityKindForRequest,
  activitySnapshot,
  beginActivity,
  clearActivitiesForTest,
  isActivityBusy,
  subscribeActivity,
} from "./activity";

describe("client activity signal", () => {
  afterEach(() => {
    clearActivitiesForTest();
  });

  it("maps agent streaming and generation requests to model activity kinds", () => {
    expect(activityKindForRequest("/api/projects/p1/agent/stream", "POST")).toBe("text");
    expect(activityKindForRequest("/api/projects/p1/novel/chapters/write", "POST")).toBe("text");
    expect(activityKindForRequest("/api/projects/p1/assets/generate", "POST")).toBe("image");
    expect(activityKindForRequest("/api/projects/p1/storyboards/generate", "POST")).toBe("image");
    expect(activityKindForRequest("/api/projects/p1/tracks/generate", "POST")).toBe("video");
    expect(activityKindForRequest("/api/projects/p1/storyboards/tts", "POST")).toBe("tts");
    expect(activityKindForRequest("/api/projects/p1/tasks", "GET")).toBeNull();
  });

  it("maps image refinement, view derivation and breakdown creation to model activity kinds", () => {
    expect(activityKindForRequest("/api/projects/p1/media-candidates/c1/refine", "POST")).toBe(
      "image",
    );
    expect(activityKindForRequest("/api/projects/p1/assets/a1/derive-view", "POST")).toBe("image");
    expect(activityKindForRequest("/api/projects/p1/breakdowns", "POST")).toBe("text");
    expect(activityKindForRequest("/api/projects/p1/breakdowns", "GET")).toBeNull();
  });

  it("turns busy on immediately and notifies again when the activity ends", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeActivity(listener);

    const end = beginActivity("text");

    expect(isActivityBusy("text")).toBe(true);
    expect(activitySnapshot().text).toBe(1);
    expect(listener).toHaveBeenCalledTimes(1);

    end();

    expect(isActivityBusy("text")).toBe(false);
    expect(activitySnapshot().text).toBe(0);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });
});
