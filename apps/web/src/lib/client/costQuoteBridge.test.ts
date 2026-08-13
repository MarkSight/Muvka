import { describe, expect, it } from "vitest";
import { getBatchCostQuote } from "./costQuoteBridge";

describe("cost quote bridge", () => {
  it("returns an explicit unavailable state without inventing a zero cost", async () => {
    await expect(
      getBatchCostQuote({
        projectId: "project-1",
        taskType: "video_generation",
        count: 3,
      }),
    ).resolves.toEqual({ state: "unavailable" });
  });
});
