import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { needsAdoption, shouldRenderCandidateStrip } from "@/components/mediaCandidateStripModel";
import { groupMediaCandidates } from "@/lib/client/assetProjection";
import { describe, expect, it, vi } from "vitest";
import {
  adoptCandidateWithGateConfirm,
  adoptTrackCandidateWithConfirm,
  canonicalizeBareAssetIds,
  classifyStoryboardAssetLinks,
  durationAdjustmentCount,
  isTrackVideoUngenerated,
  mergeAssetMentionCatalogs,
  promoteStoryboardAssetToImageReference,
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

describe("storyboard asset roles (F-099 / F-102)", () => {
  const catalog = [
    { assetId: "ast_hero", assetKind: "asset" as const, name: "Hero", type: "character" },
    { assetId: "ast_side", assetKind: "asset" as const, name: "Sidekick", type: "character" },
    { assetId: "ast_room", assetKind: "asset" as const, name: "Room", type: "scene" },
    { assetId: "ast_cup", assetKind: "asset" as const, name: "Cup", type: "prop" },
    { assetId: "ast_hat", assetKind: "asset" as const, name: "Hat", type: "prop" },
  ];
  const link = (assetId: string, order: number) => ({
    storyboardId: "sb1",
    assetId,
    assetKind: "asset",
    order,
  });
  const links = [
    link("ast_room", 0),
    link("ast_hero", 1),
    link("ast_side", 2),
    link("ast_cup", 3),
    link("ast_hat", 4),
  ];

  it("marks only the first two (scene + lead character) as image references, the rest as mentions", () => {
    const roles = classifyStoryboardAssetLinks(links, catalog);
    expect(roles.map((entry) => [entry.link.assetId, entry.role])).toEqual([
      ["ast_room", "image"],
      ["ast_hero", "image"],
      ["ast_side", "mention"],
      ["ast_cup", "mention"],
      ["ast_hat", "mention"],
    ]);
  });

  it("marks every link as an image reference when there are at most two", () => {
    const roles = classifyStoryboardAssetLinks(links.slice(0, 2), catalog);
    expect(roles.every((entry) => entry.role === "image")).toBe(true);
  });

  it("promoting a mention writes the new order back with that asset first among its type", () => {
    const ids = promoteStoryboardAssetToImageReference(links, "ast_side", catalog);
    // 同类型被替换：场景保持，被点的角色排到角色首位。
    expect(ids).toEqual(["ast_room", "ast_side", "ast_hero", "ast_cup", "ast_hat"]);
  });

  it("returns null when promoting would not change the image references", () => {
    expect(promoteStoryboardAssetToImageReference(links, "ast_cup", catalog)).toBeNull();
    expect(promoteStoryboardAssetToImageReference(links, "ast_hero", catalog)).toBeNull();
  });
});

describe("asset names instead of ast_ ids (F-102)", () => {
  const catalog = [
    { assetId: "ast_hero", assetKind: "asset" as const, name: "Hero", type: "character" },
  ];

  it("turns bare ast ids (with or without @) into canonical mention tokens", () => {
    expect(canonicalizeBareAssetIds("@ast_hero walks, ast_hero waves", catalog)).toBe(
      "@[asset:ast_hero] walks, @[asset:ast_hero] waves",
    );
  });

  it("leaves already canonical tokens and unknown ids untouched", () => {
    const text = "@[asset:ast_hero] meets ast_unknown";
    expect(canonicalizeBareAssetIds(text, catalog)).toBe(text);
  });

  it("merges catalogs without duplicating the same asset", () => {
    const merged = mergeAssetMentionCatalogs(catalog, [
      ...catalog,
      { assetId: "ast_far", assetKind: "asset" as const, name: "Far", type: "scene" },
    ]);
    expect(merged.map((item) => item.assetId)).toEqual(["ast_hero", "ast_far"]);
  });
});

describe("adoptTrackCandidateWithConfirm (F-106)", () => {
  const base = "/api/projects/p1/tracks/trk_1/candidates/cnd_1/select";

  it("adopts with one plain POST when the gate lets it through", async () => {
    const request = vi.fn(async () => ({}));
    const confirm = vi.fn(async () => true);

    const outcome = await adoptTrackCandidateWithConfirm({
      request,
      projectId: "p1",
      trackId: "trk_1",
      candidateId: "cnd_1",
      confirm,
    });

    expect(outcome).toBe("adopted");
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(base, { method: "POST", json: {} });
    expect(confirm).not.toHaveBeenCalled();
  });

  it("confirms on 409 and resubmits with confirmed and a reason", async () => {
    const request = vi.fn(async (_path: string, init?: { json?: unknown }) => {
      if (!(init?.json as { confirmed?: boolean } | undefined)?.confirmed)
        throw new Error("visual_gate_confirmation_required");
      return {};
    });
    const confirm = vi.fn(async () => true);

    const outcome = await adoptTrackCandidateWithConfirm({
      request,
      projectId: "p1",
      trackId: "trk_1",
      candidateId: "cnd_1",
      confirm,
    });

    expect(outcome).toBe("adopted");
    expect(confirm).toHaveBeenCalledTimes(1);
    const second = request.mock.calls[1] as unknown as [string, { json: Record<string, unknown> }];
    expect(second[0]).toBe(base);
    expect(second[1].json).toMatchObject({ confirmed: true });
    expect(String(second[1].json.reason).length).toBeGreaterThan(0);
  });

  it("stops when the user declines and rethrows other errors", async () => {
    const declined = vi.fn(async () => {
      throw new Error("visual_gate_confirmation_required");
    });
    expect(
      await adoptTrackCandidateWithConfirm({
        request: declined,
        projectId: "p1",
        trackId: "trk_1",
        candidateId: "cnd_1",
        confirm: async () => false,
      }),
    ).toBe("cancelled");
    expect(declined).toHaveBeenCalledTimes(1);

    await expect(
      adoptTrackCandidateWithConfirm({
        request: async () => {
          throw new Error("candidate_visual_mismatch");
        },
        projectId: "p1",
        trackId: "trk_1",
        candidateId: "cnd_1",
        confirm: async () => true,
      }),
    ).rejects.toThrow("candidate_visual_mismatch");
  });
});

describe("video track adoption wiring (source tripwire)", () => {
  it("adopts video candidates through the dedicated route, never PATCH tracks", () => {
    const page = readFileSync(fileURLToPath(new URL("./page.tsx", import.meta.url)), "utf8");
    expect(page).toContain("adoptTrackCandidateWithConfirm({");
    expect(page).toContain("t.trackVideoGateConfirmAdopt");
    expect(page).not.toContain("json: { selectedCandidateId: input.candidateId }");
  });
});
