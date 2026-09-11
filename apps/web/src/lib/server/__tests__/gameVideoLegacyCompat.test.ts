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

describe("regression: game_video legacy compatibility skill baseline drift（20260905）", () => {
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
      comic: "3019acf8813a03fa1cd2b79b06b1dfd4ec759210ad2d24c3c4f9605a5c391ff5",
      videoCourse: "6f6acd54eb2470ab5a89485250f9301c13b7c6e626b2c0d50b74b474236f3c30",
      adSeries: "f61daaa029e5e5217cc05bb3e659b0195a704dd7d6ef916b0e6bdf259974a86f",
      frozenPrompt: "7d1b91a4d216bde7e09bc06eac9a41f72435b6e9fc2bf287f340fdb609135090",
      skillCount: 221,
      skillIndexCount: 27,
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
