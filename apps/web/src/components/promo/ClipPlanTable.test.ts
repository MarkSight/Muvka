import { describe, expect, it } from "vitest";
import { filterClipPlanAssets, paginateClipPlanAssets } from "./ClipPlanTable";

const assets = Array.from({ length: 200 }, (_, index) => ({
  id: `role-${index + 1}`,
  name: `Role ${index + 1}`,
  type: "character" as const,
}));

describe("ClipPlanTable asset selection", () => {
  it("searches by stable id or display name across a large asset set", () => {
    expect(filterClipPlanAssets(assets, "role-199", "character")).toEqual([assets[198]]);
    expect(filterClipPlanAssets(assets, "Role 200", "character")).toEqual([assets[199]]);
  });

  it("paginates 200 assets without changing the id-based selection source", () => {
    const page = paginateClipPlanAssets(assets, 4, 24);
    expect(page.items).toHaveLength(24);
    expect(page.items[0]?.id).toBe("role-73");
    expect(page.totalPages).toBe(9);
    expect(page.total).toBe(200);
  });
});
