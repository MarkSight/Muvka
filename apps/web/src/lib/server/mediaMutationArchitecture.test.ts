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

    // 2026-09-05: runImageGeneration's new merged-authoring phase (promptMode:
    // "regenerate") added a 4th abort-checkpoint, mirroring the same pattern
    // as the pre-existing three (see docs/designs/2026-09-05-提示词生成与媒体
    // 生成原子化.md). The creation_generation worker (首页会话式生成与项目
    // 选择 T022) adds the fifth guard with the same invariant.
    expect(workers.match(/if \(signal\?\.aborted\) \{/g)).toHaveLength(5);
    expect(workers).toContain('target.setState("idle")');
    expect(workers).toContain("transitionStoryboardAudio");
    expect(workers).toContain("discardVideoCandidate(db, candidateId)");
  });
});
