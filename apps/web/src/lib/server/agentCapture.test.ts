import { describe, expect, it } from "vitest";
import { inferEpisodeCaptureRef } from "./agentCapture";

describe("inferEpisodeCaptureRef", () => {
  it("uses the current user turn when a captured scriptPlan has no episode attributes", () => {
    expect(inferEpisodeCaptureRef({}, "请基于分集剧本做 EP3 的导演计划")).toEqual({ episode: 3 });
  });
});
