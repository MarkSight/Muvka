import { describe, expect, it } from "vitest";
import { inferEpisodeCaptureRef } from "./agentCapture";

describe("inferEpisodeCaptureRef", () => {
  it("uses the current user turn when a captured scriptPlan has no episode attributes", () => {
    expect(inferEpisodeCaptureRef({}, "请基于分集剧本做 EP3 的导演计划")).toEqual({ episode: 3 });
  });

  it("prefers an explicit tag attribute over everything else", () => {
    expect(
      inferEpisodeCaptureRef({ scriptEpisodeId: "sep_attr" }, "做 EP3 的导演计划", "sep_surface"),
    ).toEqual({ scriptEpisodeId: "sep_attr" });
  });

  it("prefers a user-stated episode over the selected surface episode", () => {
    expect(inferEpisodeCaptureRef({}, "做 EP3 的导演计划", "sep_surface")).toEqual({ episode: 3 });
  });

  it("falls back to the surface-selected episode when no tag/user hint exists", () => {
    expect(inferEpisodeCaptureRef({}, "做一下导演计划", "sep_surface")).toEqual({
      scriptEpisodeId: "sep_surface",
    });
  });

  it("returns an empty ref when nothing resolves (caller uses most-recent fallback)", () => {
    expect(inferEpisodeCaptureRef({}, "做一下导演计划")).toEqual({});
  });
});
