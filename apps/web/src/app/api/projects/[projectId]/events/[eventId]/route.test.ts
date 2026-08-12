import { applyEventPatch } from "@/lib/server/dataObjects/narrativeCommands";
import { describe, expect, it } from "vitest";
import { PatchBody } from "./contract";

const current = { confirmState: "pending", confirmedAt: null } as const;

describe("chapter event PATCH contract", () => {
  it("validates actions and score ranges", () => {
    expect(PatchBody.safeParse({ action: "confirm" }).success).toBe(true);
    expect(PatchBody.safeParse({ action: "unknown" }).success).toBe(false);
    expect(PatchBody.safeParse({ action: "edit", emotionalIntensity: 11 }).success).toBe(false);
  });

  it("makes confirm and reject idempotent and timestamps first confirmation", () => {
    expect(applyEventPatch(current, { action: "confirm" }, 100)).toEqual({
      confirmState: "confirmed",
      confirmedAt: 100,
    });
    expect(
      applyEventPatch({ confirmState: "confirmed", confirmedAt: 100 }, { action: "confirm" }, 200),
    ).toEqual({ confirmState: "confirmed", confirmedAt: 100 });
    expect(applyEventPatch(current, { action: "reject" }, 100)).toEqual({
      confirmState: "rejected",
    });
  });

  it("returns pending after unreject and marks edits as edited", () => {
    expect(
      applyEventPatch({ confirmState: "rejected", confirmedAt: 100 }, { action: "unreject" }, 200),
    ).toEqual({ confirmState: "pending", confirmedAt: null });
    expect(
      applyEventPatch(current, { action: "edit", coreEvent: "新事件", notes: "备注" }, 300),
    ).toEqual({ confirmState: "edited", confirmedAt: 300, coreEvent: "新事件", notes: "备注" });
  });
});
