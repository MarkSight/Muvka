import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  PRODUCTION_PIPELINE,
  type ReadinessState,
  evaluateStagePreconditions,
  readinessFromCounts,
  unmetPreconditions,
} from "./productionPipeline.js";

const NONE: ReadinessState = {
  scriptContent: false,
  characterBios: false,
  worldbuilding: false,
  assets: false,
};
const ALL: ReadinessState = {
  scriptContent: true,
  characterBios: true,
  worldbuilding: true,
  assets: true,
};

describe("productionPipeline", () => {
  it("reports director-planning blockers the user could not previously see", () => {
    // The ses_d8b66a1d… situation: episodes/skeleton exist but no script body,
    // bios, or worldbuilding. The shooting_plan stage must surface all three.
    expect(unmetPreconditions("shooting_plan", NONE).sort()).toEqual([
      "characterBios",
      "scriptContent",
      "worldbuilding",
    ]);
  });

  it("clears all blockers once the prerequisites exist", () => {
    expect(unmetPreconditions("shooting_plan", ALL)).toEqual([]);
    expect(unmetPreconditions("storyboard_table", ALL)).toEqual([]);
  });

  it("gates storyboard stages on generated assets", () => {
    const scriptedNoAssets: ReadinessState = { ...ALL, assets: false };
    expect(unmetPreconditions("storyboard_table", scriptedNoAssets)).toEqual(["assets"]);
    expect(unmetPreconditions("video_tracks", scriptedNoAssets)).toEqual(["assets"]);
  });

  it("returns met/unmet status for every declared precondition", () => {
    const status = evaluateStagePreconditions("shooting_plan", {
      ...NONE,
      scriptContent: true,
    });
    expect(status).toEqual([
      { key: "scriptContent", met: true },
      { key: "characterBios", met: false },
      { key: "worldbuilding", met: false },
    ]);
  });

  it("treats an unknown stage as having no preconditions", () => {
    expect(unmetPreconditions("not_a_stage", NONE)).toEqual([]);
  });

  it("derives readiness from overview counts (scriptedEpisodes, not extractState)", () => {
    expect(
      readinessFromCounts({ scriptedEpisodes: 0, characterBios: 0, worldbuilding: 0, assets: 0 }),
    ).toEqual(NONE);
    expect(
      readinessFromCounts({ scriptedEpisodes: 2, characterBios: 6, worldbuilding: 8, assets: 0 }),
    ).toEqual({
      scriptContent: true,
      characterBios: true,
      worldbuilding: true,
      assets: false,
    });
  });

  it("stays aligned with the production page tab kinds", () => {
    const page = readFileSync(
      fileURLToPath(new URL("../../app/p/[projectId]/production/page.tsx", import.meta.url)),
      "utf8",
    );
    for (const stage of PRODUCTION_PIPELINE) {
      expect(page).toContain(`"${stage.id}"`);
    }
  });
});
