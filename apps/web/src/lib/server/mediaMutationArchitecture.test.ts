import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

function source(relative: string): string {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
}

describe("media mutation architecture", () => {
  it("routes UI, canvas, and agent deletion through one project-scoped boundary", () => {
    const assetRoute = source("../../app/api/projects/[projectId]/assets/[assetId]/route.ts");
    const trackRoute = source("../../app/api/projects/[projectId]/tracks/[trackId]/route.ts");
    const canvasRoute = source("../../app/api/projects/[projectId]/canvas/node/route.ts");
    const agent = source("./agent.ts");

    expect(assetRoute).toContain("deleteAssets");
    expect(trackRoute).toContain("deleteTracks");
    expect(canvasRoute).toContain("deleteAssets");
    expect(canvasRoute).toContain("deleteDerivedAssets");
    expect(canvasRoute).toContain("deleteStoryboardRows");
    expect(canvasRoute).toContain("deleteVideoTrackRows");
    expect(agent).toContain('from "./mediaMutations"');
    expect(source("./dataObjects/assetCommands.ts")).toContain("deleteAssetRows");
    expect(source("./dataObjects/assetCommands.ts")).toContain("deleteDerivedAssetRows");
  });

  it("does not persist failure candidates or clear prior object errors after cancellation", () => {
    const workers = source("./workers.ts");

    // Tripwire only: preserve the existing cancellation checkpoints without
    // rejecting additional guards. Actual queued/running/late-result behavior
    // is exercised by creationBatchLifecycle and scopeTaskSubmission tests.
    expect(workers.match(/if \(signal\?\.aborted\) \{/g)?.length ?? 0).toBeGreaterThanOrEqual(5);
    expect(workers).toContain('target.setState("idle")');
    expect(workers).toContain("transitionStoryboardAudio");
    expect(workers).toContain("discardVideoCandidate(db, candidateId)");
  });
});
