import { describe, expect, it } from "vitest";
import { projectStagePrimaryWarmupTarget, projectWarmupTargets } from "./projectWarmup";

describe("project warmup targets", () => {
  it("deduplicates route and api warmup work in stage order", () => {
    expect(
      projectWarmupTargets("p1", ["novel", "canvas", "novel"]).map((target) => target.url),
    ).toEqual([
      "/p/p1/novel",
      "/api/projects/p1/chapters?view=summary",
      "/api/projects/p1/novel/bible",
      "/p/p1/canvas",
      "/api/projects/p1/episodes",
      "/api/projects/p1/assets?view=summary",
      "/api/projects/p1/tracks?view=summary",
      "/api/status/connections",
    ]);
  });

  it("marks full page query keys separately from summary warmup", () => {
    expect(projectStagePrimaryWarmupTarget("p1", "assets")).toMatchObject({
      queryKey: ["assets", "p1"],
      url: "/api/projects/p1/assets",
      cacheRole: "page",
    });
    expect(projectStagePrimaryWarmupTarget("p1", "novel")).toMatchObject({
      queryKey: ["bible", "p1"],
      url: "/api/projects/p1/novel/bible",
      cacheRole: "page",
    });
    expect(projectWarmupTargets("p1", ["novel"])).toContainEqual({
      type: "api",
      cacheRole: "summary",
      queryKey: ["chapters-summary", "p1"],
      url: "/api/projects/p1/chapters?view=summary",
    });
  });
});
