import { join } from "node:path";
import { createDb, runMigrations, scenarioConfigs } from "@markartland/db";
import { describe, expect, it } from "vitest";
import {
  deleteScenarioConfig,
  listScenarioSummaries,
  resolveCreatableScenario,
  resolveProjectScenario,
  saveScenarioConfig,
} from "./scenarios";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

const CUSTOM = {
  id: "teaching_video",
  name: "教学视频",
  description: "设计到生成",
  icon: "graduation-cap",
  published: true,
  entryStageId: "tasks" as string | null,
  stages: [
    { id: "tasks", panel: false },
    { id: "assets", panel: true },
  ],
  skills: ["production-skills"],
  rolePrompt: "You build teaching videos.",
};

describe("resolveProjectScenario", () => {
  it("D1: a custom DB row resolves with its own stages, skills and role prompt", () => {
    const db = makeDb();
    saveScenarioConfig(db, CUSTOM);
    const scenario = resolveProjectScenario(db, "teaching_video");
    expect(scenario.id).toBe("teaching_video");
    expect(scenario.stages.map((s) => s.id)).toEqual(["tasks", "assets"]);
    expect(scenario.stages[1]?.panel).toBe(true);
    expect(scenario.skills).toEqual(["production-skills"]);
    expect(scenario.rolePrompt).toBe("You build teaching videos.");
    expect(scenario.entryStageId).toBe("tasks");
    // Custom scenarios show plain text, not i18n keys.
    expect(scenario.nameKey).toBeUndefined();
  });

  it("D2: a DB override row shadows the builtin with the same id", () => {
    const db = makeDb();
    saveScenarioConfig(db, {
      ...CUSTOM,
      id: "comic_drama",
      name: "漫剧改",
      stages: [{ id: "novel", panel: true }],
      entryStageId: "novel",
    });
    const scenario = resolveProjectScenario(db, "comic_drama");
    expect(scenario.name).toBe("漫剧改");
    expect(scenario.stages.map((s) => s.id)).toEqual(["novel"]);
    // Overridden builtins display the admin text, not the i18n default.
    expect(scenario.nameKey).toBeUndefined();
  });

  it("D3: unknown/null projectType falls back to the comic_drama builtin", () => {
    const db = makeDb();
    for (const type of ["never_seen", null, undefined, ""]) {
      const scenario = resolveProjectScenario(db, type);
      expect(scenario.id).toBe("comic_drama");
      expect(scenario.available).toBe(true);
    }
  });

  it("D4: a row whose composed stages are empty falls back to comic_drama entirely", () => {
    const db = makeDb();
    // Bypass save validation to simulate catalog evolution stranding a row.
    db.insert(scenarioConfigs)
      .values({
        id: "stranded",
        name: "Stranded",
        description: "",
        icon: "boxes",
        published: true,
        entryStageId: null,
        stages: [{ id: "removed_capability", panel: false }],
        skills: [],
        rolePrompt: null,
        updatedAt: Date.now(),
      })
      .run();
    const scenario = resolveProjectScenario(db, "stranded");
    expect(scenario.id).toBe("comic_drama");
    expect(scenario.stages.length).toBeGreaterThan(0);
  });

  it("A7: publish state does not affect resolution for existing projects", () => {
    const db = makeDb();
    saveScenarioConfig(db, { ...CUSTOM, published: false });
    expect(resolveProjectScenario(db, "teaching_video").id).toBe("teaching_video");
  });
});

describe("listScenarioSummaries (D7)", () => {
  it("lists builtins (with override flags) plus custom rows", () => {
    const db = makeDb();
    saveScenarioConfig(db, CUSTOM);
    saveScenarioConfig(db, { ...CUSTOM, id: "comic_drama", name: "漫剧改" });
    const summaries = listScenarioSummaries(db);
    const ids = summaries.map((s) => s.config.id);
    expect(ids).toContain("comic_drama");
    expect(ids).toContain("video_course");
    expect(ids).toContain("teaching_video");
    const comic = summaries.find((s) => s.config.id === "comic_drama");
    expect(comic?.builtin).toBe(true);
    expect(comic?.overridden).toBe(true);
    expect(comic?.config.name).toBe("漫剧改");
    const custom = summaries.find((s) => s.config.id === "teaching_video");
    expect(custom?.builtin).toBe(false);
    expect(custom?.available).toBe(true);
    const preview = summaries.find((s) => s.config.id === "video_course");
    expect(preview?.available).toBe(false);
  });
});

describe("resolveCreatableScenario (D6)", () => {
  it("allows published+available, blocks unpublished, blocks stage-less previews", () => {
    const db = makeDb();
    expect(resolveCreatableScenario(db, "comic_drama")?.id).toBe("comic_drama");
    expect(resolveCreatableScenario(db, "video_course")).toBeNull();
    saveScenarioConfig(db, { ...CUSTOM, published: false });
    expect(resolveCreatableScenario(db, "teaching_video")).toBeNull();
    saveScenarioConfig(db, CUSTOM);
    expect(resolveCreatableScenario(db, "teaching_video")?.id).toBe("teaching_video");
    expect(resolveCreatableScenario(db, "never_seen")).toBeNull();
  });
});

describe("saveScenarioConfig validation (D9)", () => {
  it("rejects unknown stage ids, duplicate stages, and entry stages outside the composition", () => {
    const db = makeDb();
    expect(
      saveScenarioConfig(db, { ...CUSTOM, stages: [{ id: "not_a_stage", panel: false }] }),
    ).toEqual({ error: "invalid_stages" });
    expect(
      saveScenarioConfig(db, {
        ...CUSTOM,
        stages: [
          { id: "tasks", panel: false },
          { id: "tasks", panel: true },
        ],
      }),
    ).toEqual({ error: "duplicate_stages" });
    expect(saveScenarioConfig(db, { ...CUSTOM, entryStageId: "novel" })).toEqual({
      error: "invalid_entry_stage",
    });
    expect(listScenarioSummaries(db).some((s) => s.config.id === "teaching_video")).toBe(false);
  });

  it("upserts by id (PUT is idempotent)", () => {
    const db = makeDb();
    saveScenarioConfig(db, CUSTOM);
    saveScenarioConfig(db, { ...CUSTOM, name: "教学视频 v2" });
    const rows = db.select().from(scenarioConfigs).all();
    expect(rows.length).toBe(1);
    expect(rows[0]?.name).toBe("教学视频 v2");
  });
});

describe("deleteScenarioConfig (D9 reset/delete)", () => {
  it("removes stored rows and reports missing ones", () => {
    const db = makeDb();
    expect(deleteScenarioConfig(db, "comic_drama")).toBe(false);
    saveScenarioConfig(db, { ...CUSTOM, id: "comic_drama" });
    expect(deleteScenarioConfig(db, "comic_drama")).toBe(true);
    // Reset restores the builtin default composition.
    const scenario = resolveProjectScenario(db, "comic_drama");
    expect(scenario.stages.length).toBe(8);
    expect(scenario.nameKey).toBe("scenario_comic_drama");
  });
});
