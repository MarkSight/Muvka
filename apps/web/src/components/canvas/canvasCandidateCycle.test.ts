import { describe, expect, it } from "vitest";
import { nextCandidateId } from "./canvasCandidateCycle";
import { LOD_BLOCK_THRESHOLD, LOD_LABEL_THRESHOLD, resolveLodTier } from "./canvasLod";

describe("canvas candidate cycle and LOD", () => {
  const candidates = [{ id: "a" }, { id: "b" }, { id: "c" }];

  it("cycles forward/backward with wraparound", () => {
    expect(nextCandidateId(candidates, "a", 1)).toBe("b");
    expect(nextCandidateId(candidates, "c", 1)).toBe("a");
    expect(nextCandidateId(candidates, "a", -1)).toBe("c");
    expect(nextCandidateId(candidates, "missing", 1)).toBe("b");
    expect(nextCandidateId([{ id: "only" }], "only", 1)).toBeNull();
  });

  it("uses full, label, and block tiers at named boundaries", () => {
    expect(resolveLodTier(LOD_LABEL_THRESHOLD)).toBe("full");
    expect(resolveLodTier(LOD_LABEL_THRESHOLD - 0.01)).toBe("label");
    expect(resolveLodTier(LOD_BLOCK_THRESHOLD - 0.01)).toBe("block");
  });
});
