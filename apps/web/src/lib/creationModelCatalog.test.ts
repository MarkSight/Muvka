import { describe, expect, it } from "vitest";
import { visibleCreationCatalog } from "./creationModelCatalog";
import { localCatalogFixture, seedreamCatalogFixture } from "./creationModelCatalog.fixture";

/*
 * 20260926 可见性规则: the composer's dropdown shows exactly the models whose
 * provider connection is enabled — availability !== "unavailable" (`degraded`
 * still counts as enabled). The shell strips the raw catalog response through
 * `visibleCreationCatalog` before anything downstream reads it.
 */
describe("visibleCreationCatalog (下拉只显示已启用且连通的模型)", () => {
  it("keeps every entry of an enabled provider", () => {
    const enabled = [...localCatalogFixture(), ...seedreamCatalogFixture()];
    expect(visibleCreationCatalog(enabled)).toEqual(enabled);
  });

  it("drops every entry of a disabled provider", () => {
    const disabled = [
      ...localCatalogFixture("unavailable"),
      ...seedreamCatalogFixture("unavailable"),
    ];
    expect(visibleCreationCatalog(disabled)).toEqual([]);
  });

  it("keeps degraded families (the connection is enabled, just failing)", () => {
    const degraded = localCatalogFixture("degraded");
    expect(visibleCreationCatalog(degraded)).toEqual(degraded);
  });

  it("keeps the enabled half of a mixed catalog (local off, cloud on)", () => {
    const mixed = [...localCatalogFixture("unavailable"), ...seedreamCatalogFixture()];
    const visible = visibleCreationCatalog(mixed);
    expect(visible).toHaveLength(seedreamCatalogFixture().length);
    expect(visible.every((entry) => entry.capability.providerId === "doubao-seedream")).toBe(true);
  });
});
