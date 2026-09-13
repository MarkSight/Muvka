import { describe, expect, it } from "vitest";
import {
  EMPTY_STATE_CENTER_LINE_MAX,
  EMPTY_STATE_CENTER_LINE_MIN,
  TIMELINE_PAGE_SIZE,
  clampEmptyStateCenterLine,
  resolveWorkspaceView,
  timelinePaginationParams,
} from "./creationWorkspaceModel";

/* D-001/D-002/D-011：视图判定、空态几何 clamp、时间线 500 后游标分页。 */

describe("resolveWorkspaceView (D-001 empty vs active timeline)", () => {
  it("restores loading before any content view", () => {
    expect(resolveWorkspaceView("loading", null)).toBe("restore-loading");
    expect(resolveWorkspaceView("loading", "thr_1")).toBe("restore-loading");
  });

  it("restores failed before any content view", () => {
    expect(resolveWorkspaceView("failed", null)).toBe("restore-failed");
    expect(resolveWorkspaceView("failed", "thr_1")).toBe("restore-failed");
  });

  it("renders the empty generator state only without an active thread", () => {
    expect(resolveWorkspaceView("ready", null)).toBe("empty");
  });

  it("switches to the timeline view once a thread is active", () => {
    expect(resolveWorkspaceView("ready", "thr_1")).toBe("timeline");
  });
});

describe("clampEmptyStateCenterLine (D-011 30–38% band)", () => {
  it("keeps values inside the band unchanged", () => {
    expect(clampEmptyStateCenterLine(0.3)).toBe(EMPTY_STATE_CENTER_LINE_MIN);
    expect(clampEmptyStateCenterLine(0.34)).toBe(0.34);
    expect(clampEmptyStateCenterLine(0.38)).toBe(EMPTY_STATE_CENTER_LINE_MAX);
  });

  it("clamps below 30% and above 38% into the band", () => {
    expect(clampEmptyStateCenterLine(0)).toBe(0.3);
    expect(clampEmptyStateCenterLine(0.29)).toBe(0.3);
    expect(clampEmptyStateCenterLine(0.381)).toBe(0.38);
    expect(clampEmptyStateCenterLine(1)).toBe(0.38);
  });

  it("falls back to the documented midpoint for non-finite input", () => {
    expect(clampEmptyStateCenterLine(Number.NaN)).toBe(0.34);
    expect(clampEmptyStateCenterLine(Number.POSITIVE_INFINITY)).toBe(0.38);
  });
});

describe("timelinePaginationParams (D-011 500-per-page after-cursor)", () => {
  it("defaults to the 500-request page without a cursor", () => {
    expect(timelinePaginationParams({})).toEqual({ limit: TIMELINE_PAGE_SIZE, cursor: null });
    expect(timelinePaginationParams({ cursor: null })).toEqual({
      limit: TIMELINE_PAGE_SIZE,
      cursor: null,
    });
  });

  it("passes a trimmed after-cursor through with the page size", () => {
    expect(timelinePaginationParams({ cursor: "evt_42" })).toEqual({
      limit: TIMELINE_PAGE_SIZE,
      cursor: "evt_42",
    });
    expect(timelinePaginationParams({ cursor: "  evt_42  " })).toEqual({
      limit: TIMELINE_PAGE_SIZE,
      cursor: "evt_42",
    });
    expect(timelinePaginationParams({ cursor: "   " })).toEqual({
      limit: TIMELINE_PAGE_SIZE,
      cursor: null,
    });
  });

  it("clamps the requested limit into 1..500", () => {
    expect(timelinePaginationParams({ limit: 1000 }).limit).toBe(500);
    expect(timelinePaginationParams({ limit: 120 }).limit).toBe(120);
    expect(timelinePaginationParams({ limit: 0 }).limit).toBe(1);
    expect(timelinePaginationParams({ limit: -5 }).limit).toBe(1);
    expect(timelinePaginationParams({ limit: 12.9 }).limit).toBe(12);
  });
});
