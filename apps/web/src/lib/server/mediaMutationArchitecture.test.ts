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

    expect(assetRoute).toContain("deleteAssetRows");
    expect(trackRoute).toContain("deleteVideoTrackRows");
    expect(canvasRoute).toContain("deleteAssetRows");
    expect(canvasRoute).toContain("deleteDerivedAssetRows");
    expect(canvasRoute).toContain("deleteStoryboardRows");
    expect(canvasRoute).toContain("deleteVideoTrackRows");
    expect(agent).toContain('from "./mediaMutations"');
  });

  it("does not persist failure candidates or clear prior object errors after cancellation", () => {
    const workers = source("./workers.ts");

    expect(workers.match(/if \(signal\?\.aborted\) \{/g)).toHaveLength(3);
    expect(workers).toContain('target.setState("idle")');
    expect(workers).toContain('.set({ audioState: "idle", updatedAt: now() })');
    expect(workers).toContain(
      "db.delete(videoCandidates).where(eq(videoCandidates.id, candidateId)).run()",
    );
  });
});
