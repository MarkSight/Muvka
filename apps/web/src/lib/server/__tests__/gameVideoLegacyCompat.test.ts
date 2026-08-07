import { createHash } from "node:crypto";
import { join } from "node:path";
import { DEFAULT_BASE_PROMPT, DEFAULT_ROLE_PROMPT, buildSystemPrompt } from "@markartland/agent";
import { createDb, runMigrations, videoTracks } from "@markartland/db";
import { FileSkillSource, builtinLibraryDir } from "@markartland/skills";
import { describe, expect, it } from "vitest";
import { getScenario } from "../../scenarios/registry";
import { resolveProjectScenario } from "../scenarios";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(
    db,
    join(__dirname, "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle"),
  );
  return db;
}

function sha256(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

describe("game_video legacy compatibility", () => {
  it("records immutable composition, prompt, skill-index, and nullable-track baselines", () => {
    const db = makeDb();
    db.insert(videoTracks)
      .values({
        id: "trk_legacy",
        projectId: "prj_legacy",
        order: 0,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const track = db.select().from(videoTracks).get();
    const skills = new FileSkillSource([builtinLibraryDir()]);
    const frozenPrompt = buildSystemPrompt({
      rolePrompt: DEFAULT_ROLE_PROMPT,
      basePrompt: DEFAULT_BASE_PROMPT,
      skillsIndex: [{ name: "story-skeleton", description: "Build a story skeleton." }],
    });
    const baselines = {
      comic: sha256(JSON.stringify(getScenario("comic_drama"))),
      videoCourse: sha256(JSON.stringify(getScenario("video_course"))),
      adSeries: sha256(JSON.stringify(getScenario("ad_series"))),
      frozenPrompt: sha256(frozenPrompt),
      skillCount: skills.all().length,
      skillIndexCount: skills.index().length,
      aspectRatio: track?.aspectRatio,
      resolution: track?.resolution,
    };
    expect(baselines).toEqual({
      comic: "ea12d089c5349055e8112da59be141e55b2e34501c9d1edf4fb8100dd82214ea",
      videoCourse: "0bb842a8256dbc990e186c6e68d86d97806b97e052bee44f0a132aee378d16ea",
      adSeries: "0945d6d137d4bd425c0c6814c40820f0114ccfb9a510a3239cf2816f2bcf244d",
      frozenPrompt: "d1146c9a4280816d71b445e566deef1c2cc36f99ab29053b483cdfa2ca47e2fc",
      skillCount: 216,
      skillIndexCount: 43,
      aspectRatio: null,
      resolution: null,
    });
  });

  it("resolves an existing unpublished game_video project without falling back", () => {
    const db = makeDb();
    const resolved = resolveProjectScenario(db, "game_video");
    expect(resolved.id).toBe("game_video");
    expect(resolved.available).toBe(true);
    expect(resolved.stages).toEqual(getScenario("game_video").stages);
    expect(getScenario("game_promo").stages.map((stage) => stage.id)).toEqual([
      "script",
      "assets",
      "canvas",
      "production",
      "promo_batch",
      "delivery",
    ]);
  });
});
