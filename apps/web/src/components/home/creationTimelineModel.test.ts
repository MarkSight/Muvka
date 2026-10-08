import { describe, expect, it } from "vitest";
import type { TimelineOutputRow, TimelineRequestRow } from "./creationTimelineModel";
import {
  TIMELINE_REQUESTS_PAGE_SIZE,
  aggregateTimeline,
  appendTimelinePage,
  nextActionsForOutput,
  timelineCandidateStateKey,
  timelineRequestView,
  timelineRequestsUrl,
  timelineStateKey,
} from "./creationTimelineModel";

/* D-006/D-025/C-003：聚合、倒序、partial 分组、动作能力门控、分页拼接。 */

function request(id: string, overrides: Partial<TimelineRequestRow> = {}): TimelineRequestRow {
  return {
    id,
    state: "succeeded",
    createdAt: 1000,
    modality: "video",
    promptText: `prompt ${id}`,
    ...overrides,
  };
}

function output(
  id: string,
  requestId: string,
  overrides: Partial<TimelineOutputRow> = {},
): TimelineOutputRow {
  return {
    id,
    requestId,
    ordinal: 0,
    state: "ready",
    ...overrides,
  };
}

describe("creationTimelineModel.aggregateTimeline", () => {
  // 事故与完整链路：docs/fixlog/2026-10-08-删除候选残留.md。
  it("regression: 删除候选后仍显示失败卡，刷新后再次出现（2026-10-08）", () => {
    const rows = [
      output("removed", "r1", { state: "deleted", errorReason: "Generation cancelled" }),
      output("kept", "r1", { ordinal: 1, state: "ready", mediaVersionId: "mv-kept" }),
    ];
    const views = aggregateTimeline([request("r1")], rows);
    expect(views[0]?.outputs.map((entry) => entry.id)).toEqual(["kept"]);
    expect(views[0]?.failed).toEqual([]);
    expect(views[0]?.isPartial).toBe(false);
    const empty = timelineRequestView(request("r1"), rows.slice(0, 1));
    expect(empty.outputs).toEqual([]);
    expect(empty.promptText).toBe("prompt r1");
  });

  it("groups output rows under their request, sorted by ordinal", () => {
    const views = aggregateTimeline(
      [request("r1")],
      [output("o2", "r1", { ordinal: 1 }), output("o1", "r1", { ordinal: 0 })],
    );
    expect(views).toHaveLength(1);
    expect(views[0]?.outputs.map((entry) => entry.id)).toEqual(["o1", "o2"]);
  });

  it("sorts requests newest first with the id descending as tiebreak (C-003)", () => {
    const views = aggregateTimeline(
      [
        request("r_old", { createdAt: 1 }),
        request("r_new", { createdAt: 2 }),
        request("r_tie", { createdAt: 2 }),
      ],
      [],
    );
    // 先按 createdAt 倒序，再按 id 倒序——`r_tie` 字典序大于 `r_new`。
    expect(views.map((view) => view.id)).toEqual(["r_tie", "r_new", "r_old"]);
  });

  it("dedupes duplicated output rows (stale page joins)", () => {
    const views = aggregateTimeline([request("r1")], [output("o1", "r1"), output("o1", "r1")]);
    expect(views[0]?.outputs).toHaveLength(1);
  });

  it("carries lineage fields through to the view model", () => {
    const views = aggregateTimeline(
      [request("r2", { parentRequestId: "r1", operation: "extend" })],
      [],
    );
    expect(views[0]?.parentRequestId).toBe("r1");
    expect(views[0]?.operation).toBe("extend");
  });
});

describe("creationTimelineModel partial failure grouping (D-006)", () => {
  it("marks partially_succeeded state as partial", () => {
    const view = timelineRequestView(request("r1", { state: "partially_succeeded" }), [
      output("o1", "r1", { state: "ready" }),
    ]);
    expect(view.isPartial).toBe(true);
  });

  it("marks mixed ready+failed outputs as partial even without the state", () => {
    const view = timelineRequestView(request("r1", { state: "running" }), [
      output("o1", "r1", { state: "ready" }),
      output("o2", "r1", { state: "failed", errorReason: "boom" }),
    ]);
    expect(view.isPartial).toBe(true);
    expect(view.succeeded.map((entry) => entry.id)).toEqual(["o1"]);
    expect(view.failed.map((entry) => entry.id)).toEqual(["o2"]);
  });

  it("keeps an all-success request out of the partial grouping", () => {
    const view = timelineRequestView(request("r1"), [output("o1", "r1")]);
    expect(view.isPartial).toBe(false);
    expect(view.failed).toHaveLength(0);
  });
});

describe("creationTimelineModel.nextActionsForOutput", () => {
  const kinds = [
    "download",
    "use_reference",
    "variant",
    "extend",
    "regenerate",
    "archive",
    "delete",
  ] as const;

  it("enables everything for a ready candidate with a stored version", () => {
    const actions = nextActionsForOutput(output("o1", "r1", { mediaVersionId: "mv_1" }));
    expect(actions.map((action) => action.kind)).toEqual(kinds);
    for (const action of actions) {
      expect(action.enabled).toBe(true);
      expect(action.disabledReasonKey).toBeNull();
    }
  });

  it("gates download and archive on the stored media version", () => {
    const actions = nextActionsForOutput(output("o1", "r1", { mediaVersionId: null }));
    const download = actions.find((action) => action.kind === "download");
    const archive = actions.find((action) => action.kind === "archive");
    expect(download?.enabled).toBe(false);
    expect(download?.disabledReasonKey).toBe("creationTimelineDownloadUnavailable");
    expect(archive?.enabled).toBe(false);
  });

  it("gates the recipe-building actions on the ready state", () => {
    const actions = nextActionsForOutput(
      output("o1", "r1", { state: "materializing", mediaVersionId: "mv_1" }),
    );
    const variant = actions.find((action) => action.kind === "variant");
    const download = actions.find((action) => action.kind === "download");
    const del = actions.find((action) => action.kind === "delete");
    expect(variant?.enabled).toBe(false);
    expect(variant?.disabledReasonKey).toBe("creationTimelineNotReady");
    expect(download?.enabled).toBe(true);
    // 2026-09-25：还在生成时没有可删的东西。
    expect(del?.enabled).toBe(false);
    expect(del?.disabledReasonKey).toBe("creationTimelineNotReady");
  });

  it("a failed candidate offers retry and delete; quarantined offers only delete", () => {
    const failed = nextActionsForOutput(
      output("o1", "r1", { state: "failed", errorReason: "boom" }),
    );
    // 2026-09-25：只要已落定就能删——失败候选丢掉其他所有动作，唯独 delete 保留。
    expect(failed.filter((action) => action.enabled).map((action) => action.kind)).toEqual([
      "regenerate",
      "delete",
    ]);
    for (const action of failed.filter(
      (entry) => entry.kind !== "regenerate" && entry.kind !== "delete",
    )) {
      expect(action.disabledReasonKey).toBe("creationTimelineFailedNoActions");
    }

    const quarantined = nextActionsForOutput(
      output("o1", "r1", { state: "quarantined", errorReason: "boom" }),
    );
    expect(quarantined.filter((action) => action.enabled).map((action) => action.kind)).toEqual([
      "delete",
    ]);
  });

  it("an already-deleted candidate offers nothing, including delete itself", () => {
    const actions = nextActionsForOutput(
      output("o1", "r1", { state: "deleted", errorReason: "boom" }),
    );
    expect(actions.every((action) => !action.enabled)).toBe(true);
    const del = actions.find((action) => action.kind === "delete");
    expect(del?.disabledReasonKey).toBe("creationTimelineAlreadyDeleted");
    for (const action of actions.filter((entry) => entry.kind !== "delete")) {
      expect(action.disabledReasonKey).toBe("creationTimelineFailedNoActions");
    }
  });
});

describe("creationTimelineModel pagination (C-003)", () => {
  it("uses the 40-request page size", () => {
    // 40 是 C-003 约定的分页上限，URL 里以 limit=40 发出。
    expect(TIMELINE_REQUESTS_PAGE_SIZE).toBe(40);
    expect(timelineRequestsUrl("thr_1")).toBe("/api/creation/threads/thr_1?requests=1&limit=40");
  });

  it("builds the C-003 URL with an encoded thread id and cursor", () => {
    const url = timelineRequestsUrl("thr/x", { cursor: "9:r9" });
    expect(url).toContain("/api/creation/threads/thr%2Fx?requests=1");
    expect(url).toContain("cursor=9%3Ar9");
  });

  it("concatenates pages and drops request ids already present", () => {
    const merged = appendTimelinePage(
      [request("r1"), request("r2")],
      [request("r2", { createdAt: 999 }), request("r3")],
    );
    expect(merged.map((entry) => entry.id)).toEqual(["r1", "r2", "r3"]);
  });

  it("does not mutate the accumulated list", () => {
    const current = [request("r1")];
    appendTimelinePage(current, [request("r2")]);
    expect(current).toHaveLength(1);
  });
});

describe("creationTimelineModel state keys", () => {
  it("maps every request state to its i18n key", () => {
    expect(timelineStateKey("draft")).toBe("creationTimelineStateDraft");
    expect(timelineStateKey("accepted")).toBe("creationTimelineStateAccepted");
    expect(timelineStateKey("queued")).toBe("creationTimelineStateQueued");
    expect(timelineStateKey("running")).toBe("creationTimelineStateRunning");
    expect(timelineStateKey("partially_succeeded")).toBe("creationTimelineStatePartial");
    expect(timelineStateKey("succeeded")).toBe("creationTimelineStateSucceeded");
    expect(timelineStateKey("failed")).toBe("creationTimelineStateFailed");
    expect(timelineStateKey("cancelled")).toBe("creationTimelineStateCancelled");
  });

  it("falls back to the raw state string for unknown states", () => {
    expect(timelineStateKey("mystery")).toBe("mystery");
    expect(timelineCandidateStateKey("mystery")).toBe("mystery");
    expect(timelineCandidateStateKey("ready")).toBe("creationTimelineCandidateReady");
    expect(timelineCandidateStateKey("quarantined")).toBe("creationTimelineCandidateQuarantined");
  });
});
