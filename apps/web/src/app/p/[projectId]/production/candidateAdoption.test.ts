import { needsAdoption, shouldRenderCandidateStrip } from "@/components/mediaCandidateStripModel";
import { groupMediaCandidates } from "@/lib/client/assetProjection";
import { describe, expect, it, vi } from "vitest";
import {
  adoptCandidateWithGateConfirm,
  durationAdjustmentCount,
  isTrackVideoUngenerated,
  storyboardReferencedExtraAssets,
} from "./candidateAdoption";

describe("adoptCandidateWithGateConfirm", () => {
  it("adopts with a plain PATCH when the gate lets it through", async () => {
    const request = vi.fn(async () => ({}));
    const confirm = vi.fn(async () => true);

    const outcome = await adoptCandidateWithGateConfirm({
      request,
      projectId: "p1",
      candidateId: "mcd_1",
      confirm,
    });

    expect(outcome).toBe("adopted");
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("/api/projects/p1/media-candidates/mcd_1", {
      method: "PATCH",
    });
    expect(confirm).not.toHaveBeenCalled();
  });

  it("asks for confirmation on a gate warning and then posts select with confirmed", async () => {
    const request = vi.fn(async (_path: string, init?: { method?: string }) => {
      if (init?.method === "PATCH") throw new Error("visual_gate_confirmation_required");
      return {};
    });
    const confirm = vi.fn(async () => true);

    const outcome = await adoptCandidateWithGateConfirm({
      request,
      projectId: "p1",
      candidateId: "mcd_1",
      confirm,
    });

    expect(outcome).toBe("adopted");
    expect(confirm).toHaveBeenCalledTimes(1);
    const second = request.mock.calls[1] as unknown as [string, { method: string; json: unknown }];
    expect(second[0]).toBe("/api/projects/p1/media-candidates/mcd_1/select");
    expect(second[1].method).toBe("POST");
    expect(second[1].json).toMatchObject({ confirmed: true, actor: "user" });
  });

  it("sends nothing more when the user declines the confirmation", async () => {
    const request = vi.fn(async () => {
      throw new Error("visual_gate_confirmation_required");
    });

    const outcome = await adoptCandidateWithGateConfirm({
      request,
      projectId: "p1",
      candidateId: "mcd_1",
      confirm: async () => false,
    });

    expect(outcome).toBe("cancelled");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("rethrows every other failure untouched", async () => {
    const request = vi.fn(async () => {
      throw new Error("candidate_not_selectable");
    });
    await expect(
      adoptCandidateWithGateConfirm({
        request,
        projectId: "p1",
        candidateId: "mcd_1",
        confirm: async () => true,
      }),
    ).rejects.toThrow("candidate_not_selectable");
  });
});

describe("storyboardReferencedExtraAssets", () => {
  const all = [{ id: "a1" }, { id: "a2" }, { id: "a3" }];

  it("returns referenced base assets that the episode asset list lacks", () => {
    const extras = storyboardReferencedExtraAssets([{ id: "a1" }], all, [
      { assetId: "a1", assetKind: "asset" },
      { assetId: "a2", assetKind: "asset" },
      { assetId: "a2", assetKind: "asset" },
      { assetId: "d9", assetKind: "derived_asset" },
    ]);
    expect(extras.map((asset) => asset.id)).toEqual(["a2"]);
  });

  it("is empty when there are no references or the project list is unknown", () => {
    expect(storyboardReferencedExtraAssets([], all, [])).toEqual([]);
    expect(
      storyboardReferencedExtraAssets([], [], [{ assetId: "a2", assetKind: "asset" }]),
    ).toEqual([]);
  });
});

describe("durationAdjustmentCount", () => {
  it("counts adjusted tracks and ignores malformed responses", () => {
    expect(
      durationAdjustmentCount({
        durationAdjustments: [
          { trackId: "t1", fromSec: 15, toSec: 10 },
          { trackId: "t2", fromSec: 1, toSec: 2 },
        ],
      }),
    ).toBe(2);
    expect(durationAdjustmentCount({ durationAdjustments: [] })).toBe(0);
    expect(durationAdjustmentCount({})).toBe(0);
    expect(durationAdjustmentCount(null)).toBe(0);
  });
});

describe("candidate list gateStatus reaches the card strip", () => {
  it("keeps gateStatus through grouping and still offers adoption with no selected candidate", () => {
    const grouped = groupMediaCandidates([
      {
        id: "mcd_1",
        targetKind: "storyboard",
        targetId: "sb_1",
        mediaKind: "image",
        filePath: "storage/images/1.png",
        state: "succeeded",
        gateStatus: "unavailable",
      },
    ]);
    const list = grouped.get("storyboard:sb_1:image") ?? [];
    expect(list[0]?.gateStatus).toBe("unavailable");
    // 单张、未采用：候选条仍要渲染，卡片上才有「采用」入口。
    expect(needsAdoption(list)).toBe(true);
    expect(
      shouldRenderCandidateStrip({
        visibleCount: list.length,
        failedCount: 0,
        isAudio: false,
        hasBackfillEntry: false,
        hasUnadopted: needsAdoption(list),
      }),
    ).toBe(true);
  });
});

describe("isTrackVideoUngenerated", () => {
  const track = { id: "t1", prompt: "a prompt", selectedCandidateId: null as string | null };

  it("counts a track with a prompt but no selected or succeeded candidate", () => {
    expect(isTrackVideoUngenerated(track, [])).toBe(true);
    expect(isTrackVideoUngenerated(track, [{ state: "failed" }, { state: "running" }])).toBe(true);
  });

  it("excludes a track that has a succeeded candidate even if none is selected", () => {
    expect(isTrackVideoUngenerated(track, [{ state: "failed" }, { state: "succeeded" }])).toBe(
      false,
    );
  });

  it("excludes a track with a selected candidate", () => {
    expect(isTrackVideoUngenerated({ ...track, selectedCandidateId: "c1" }, [])).toBe(false);
  });

  it("excludes a track without a prompt", () => {
    expect(isTrackVideoUngenerated({ ...track, prompt: "" }, [])).toBe(false);
  });
});
