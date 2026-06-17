import { describe, expect, it } from "vitest";
import { projectWarmupTargets } from "./projectWarmup";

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
});
