import { describe, expect, it } from "vitest";
import {
  buildDeliveryTimeline,
  evaluateDeliveryCompletion,
  formatTimelineFrame,
} from "./productionTimeline";

function deliverable(overrides?: Record<string, unknown>) {
  return {
    deliverableId: "dlv_main",
    kind: "main" as const,
    fps: { num: 24000, den: 1001 },
    spec: { widthPx: 1920, heightPx: 1080, container: "mp4" as const },
    shots: [
      {
        shotId: "shot_1",
        groupId: "grp_1",
        edit: { inMs: 0, outMs: 2500 },
        requiredLayers: ["subtitle"],
        audioTracks: [{ kind: "dialogue" as const, lineId: "line_1" }],
      },
      {
        shotId: "shot_2",
        groupId: "grp_1",
        edit: { inMs: 2500, outMs: 4000 },
        requiredLayers: ["cta_overlay"],
        audioTracks: [{ kind: "music" as const }],
      },
    ],
    ...overrides,
  };
}

const selections = {
  grp_1: {
    groupId: "grp_1",
    candidateId: "cand_1",
    contentHash: "sha256_cand1",
    sourceDurationMs: 8000,
  },
};

describe("buildDeliveryTimeline", () => {
  it("cuts several shots from ONE generation group with explicit in/out and layers", () => {
    const result = buildDeliveryTimeline({ deliverable: deliverable(), selections });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.items).toHaveLength(2);
    expect(result.value.items[0]).toMatchObject({
      shotId: "shot_1",
      groupId: "grp_1",
      inMs: 0,
      outMs: 2500,
      candidateId: "cand_1",
      contentHash: "sha256_cand1",
    });
    expect(result.value.items[0]?.requiredLayers).toEqual(["subtitle"]);
    expect(result.value.items[1]?.requiredLayers).toEqual(["cta_overlay"]);
    expect(result.value.totalDurationMs).toBe(4000);
  });

  it("keeps edit length separate from generation duration and rejects out-of-range cuts", () => {
    const bad = buildDeliveryTimeline({
      deliverable: deliverable({
        shots: [
          {
            shotId: "shot_1",
            groupId: "grp_1",
            edit: { inMs: 7000, outMs: 9000 },
            requiredLayers: [],
            audioTracks: [],
          },
        ],
      }),
      selections,
    });
    expect(bad).toMatchObject({ ok: false, code: "out_of_range" });
  });

  it("fails with reference_unavailable when a used group has no approved selection", () => {
    const result = buildDeliveryTimeline({
      deliverable: deliverable({
        shots: [
          {
            shotId: "shot_9",
            groupId: "grp_missing",
            edit: { inMs: 0, outMs: 1000 },
            requiredLayers: [],
            audioTracks: [],
          },
        ],
      }),
      selections,
    });
    expect(result).toMatchObject({ ok: false, code: "reference_unavailable" });
  });

  it("maps frame indices with rational fps without drift", () => {
    const { frame } = formatTimelineFrame({ num: 24000, den: 1001 }, 1000);
    expect(frame).toBe(23);
    const atSecond = formatTimelineFrame({ num: 30, den: 1 }, 2000);
    expect(atSecond.frame).toBe(60);
  });
});

describe("evaluateDeliveryCompletion", () => {
  const expected = ["dlv_main", "dlv_vertical"];
  const planShots = { dlv_main: ["shot_1", "shot_2"], dlv_vertical: ["shot_1", "shot_2"] };
  const planLayers = { dlv_main: ["subtitle", "cta_overlay"], dlv_vertical: ["subtitle"] };

  it("refuses completion when any expected deliverable is missing", () => {
    const result = evaluateDeliveryCompletion({
      expectedDeliverableIds: expected,
      composed: [
        {
          deliverableId: "dlv_main",
          coveredShotIds: ["shot_1", "shot_2"],
          requiredLayers: ["subtitle", "cta_overlay"],
        },
      ],
      planRequiredLayers: planLayers,
      planShotIds: planShots,
    });
    expect(result).toEqual({
      complete: false,
      missingDeliverables: ["dlv_vertical"],
      incompleteDeliverables: [],
    });
  });

  it("refuses completion when a composed deliverable misses shots or layers", () => {
    const result = evaluateDeliveryCompletion({
      expectedDeliverableIds: expected,
      composed: [
        {
          deliverableId: "dlv_main",
          coveredShotIds: ["shot_1"],
          requiredLayers: ["subtitle", "cta_overlay"],
        },
        { deliverableId: "dlv_vertical", coveredShotIds: ["shot_1", "shot_2"], requiredLayers: [] },
      ],
      planRequiredLayers: planLayers,
      planShotIds: planShots,
    });
    expect(result).toEqual({
      complete: false,
      missingDeliverables: [],
      incompleteDeliverables: ["dlv_main", "dlv_vertical"],
    });
  });

  it("completes only when every expected deliverable covers its required set", () => {
    const result = evaluateDeliveryCompletion({
      expectedDeliverableIds: expected,
      composed: [
        {
          deliverableId: "dlv_main",
          coveredShotIds: ["shot_1", "shot_2"],
          requiredLayers: ["subtitle", "cta_overlay"],
        },
        {
          deliverableId: "dlv_vertical",
          coveredShotIds: ["shot_1", "shot_2"],
          requiredLayers: ["subtitle"],
        },
      ],
      planRequiredLayers: planLayers,
      planShotIds: planShots,
    });
    expect(result.complete).toBe(true);
    expect(result.missingDeliverables).toEqual([]);
    expect(result.incompleteDeliverables).toEqual([]);
  });
});
