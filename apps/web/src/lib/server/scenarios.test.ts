import { join } from "node:path";
import { createDb, runMigrations, scenarioConfigs } from "@markartland/db";
import type { ScenarioConfig } from "@markartland/shared";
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

const CUSTOM: ScenarioConfig = {
  id: "teaching_video",
  name: "Teaching video",
  description: "Plan to rendered video",
  icon: "graduation-cap",
  published: true,
  entryStageId: "tasks",
  stages: [
    { id: "tasks", panel: false },
    { id: "assets", panel: true },
  ],
  skills: ["production-skills"],
  rolePrompt: "You build teaching videos.",
  objectGraph: {
    objects: ["project", "lesson", "slide", "video_track", "task"],
    relations: [
      { from: "project", to: "lesson", type: "owns" },
      { from: "lesson", to: "slide", type: "owns" },
      { from: "slide", to: "video_track", type: "renders_to" },
    ],
  },
  stageGraph: {
    nodes: [
      {
        id: "lesson_video",
        type: "generate",
        label: "Lesson video",
        inputObjects: ["lesson", "slide"],
        outputObjects: ["video_track"],
        actions: ["generate_media"],
        reviewGateId: null,
        parallel: false,
        when: null,
      },
    ],
    edges: [],
  },
  capabilityBindings: [
    {
      nodeId: "lesson_video",
      skillSlots: ["general_technique"],
      taskTypes: ["video_generation"],
      providerKinds: ["video"],
    },
  ],
  reviewGates: [
    {
      id: "lesson_review",
      label: "Lesson review",
      objectIds: ["lesson", "slide", "video_track"],
      requiredBefore: ["video_track"],
      approvers: [],
      timeoutHours: null,
      autoApproveOnTimeout: false,
      conditions: [],
    },
  ],
  customObjects: [],
  extends: null,
  parameters: [],
  requiredProviders: [],
};

describe("resolveProjectScenario", () => {
  it("D1: a custom DB row resolves with its own stages, skills, role prompt, and objects", () => {
    const db = makeDb();
    saveScenarioConfig(db, CUSTOM);
    const scenario = resolveProjectScenario(db, "teaching_video");
    expect(scenario.id).toBe("teaching_video");
    expect(scenario.stages.map((s) => s.id)).toEqual(["tasks", "assets"]);
    expect(scenario.stages[1]?.panel).toBe(true);
    expect(scenario.skills).toEqual(["production-skills"]);
    expect(scenario.rolePrompt).toBe("You build teaching videos.");
    expect(scenario.entryStageId).toBe("tasks");
    expect(scenario.objectGraph.objects).toEqual(CUSTOM.objectGraph.objects);
    expect(scenario.stageGraph.nodes.map((node) => node.id)).toEqual(["lesson_video"]);
    expect(scenario.capabilityBindings[0]?.providerKinds).toEqual(["video"]);
    expect(scenario.reviewGates[0]?.objectIds).toEqual(["lesson", "slide", "video_track"]);
    // Custom scenarios show plain text, not i18n keys.
    expect(scenario.nameKey).toBeUndefined();
  });

  it("D2: a DB override row shadows the builtin with the same id", () => {
    const db = makeDb();
    saveScenarioConfig(db, {
      ...CUSTOM,
      id: "comic_drama",
      name: "Comic override",
      stages: [{ id: "novel", panel: true }],
      entryStageId: "novel",
    });
    const scenario = resolveProjectScenario(db, "comic_drama");
    expect(scenario.name).toBe("Comic override");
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
    saveScenarioConfig(db, { ...CUSTOM, id: "comic_drama", name: "Comic override" });
    const summaries = listScenarioSummaries(db);
    const ids = summaries.map((s) => s.config.id);
    expect(ids).toContain("comic_drama");
    expect(ids).toContain("video_course");
    expect(ids).toContain("game_video");
    expect(ids).toContain("teaching_video");
    const comic = summaries.find((s) => s.config.id === "comic_drama");
    expect(comic?.builtin).toBe(true);
    expect(comic?.overridden).toBe(true);
    expect(comic?.config.name).toBe("Comic override");
    const custom = summaries.find((s) => s.config.id === "teaching_video");
    expect(custom?.builtin).toBe(false);
    expect(custom?.available).toBe(true);
    const template = summaries.find((s) => s.config.id === "video_course");
    expect(template?.config.published).toBe(true);
    expect(template?.available).toBe(true);
  });
});

describe("resolveCreatableScenario (D6)", () => {
  it("allows published+available scenarios and blocks unpublished ones", () => {
    const db = makeDb();
    expect(resolveCreatableScenario(db, "comic_drama")?.id).toBe("comic_drama");
    // The brief-sourced templates ship published — they run the same entity
    // chain as comic_drama and are creatable.
    expect(resolveCreatableScenario(db, "video_course")?.id).toBe("video_course");
    expect(resolveCreatableScenario(db, "ad_series")?.id).toBe("ad_series");
    expect(resolveCreatableScenario(db, "game_video")).toBeNull();
    expect(resolveCreatableScenario(db, "game_promo")?.id).toBe("game_promo");
    // Unpublishing a builtin still closes its creation entry.
    saveScenarioConfig(db, {
      ...(listScenarioSummaries(db).find((s) => s.config.id === "video_course")
        ?.config as ScenarioConfig),
      published: false,
    });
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

  it("rejects unknown workflow objects and relations outside the scenario object graph", () => {
    const db = makeDb();
    expect(
      saveScenarioConfig(db, {
        ...CUSTOM,
        objectGraph: { objects: ["project", "not_real"], relations: [] },
      }),
    ).toEqual({ error: "invalid_objects" });
    expect(
      saveScenarioConfig(db, {
        ...CUSTOM,
        objectGraph: {
          objects: ["project", "lesson"],
          relations: [{ from: "lesson", to: "slide", type: "owns" }],
        },
      }),
    ).toEqual({ error: "broken_object_relations" });
  });

  it("rejects workflow nodes, bindings, and review gates that reference missing owners", () => {
    const db = makeDb();
    expect(
      saveScenarioConfig(db, {
        ...CUSTOM,
        stageGraph: {
          nodes: [
            {
              id: "bad_node",
              type: "generate",
              label: "Bad node",
              inputObjects: ["lesson"],
              outputObjects: ["missing_object"],
              actions: ["generate_text"],
              reviewGateId: null,
              parallel: false,
              when: null,
            },
          ],
          edges: [],
        },
      }),
    ).toEqual({ error: "broken_stage_graph" });
    expect(
      saveScenarioConfig(db, {
        ...CUSTOM,
        stageGraph: {
          ...CUSTOM.stageGraph,
          edges: [{ from: "lesson_video", to: "missing_node", condition: null }],
        },
      }),
    ).toEqual({ error: "broken_stage_graph" });
    expect(
      saveScenarioConfig(db, {
        ...CUSTOM,
        capabilityBindings: [
          {
            nodeId: "missing_node",
            skillSlots: ["workflow_skill"],
            taskTypes: ["creative_document_generation"],
            providerKinds: ["text"],
          },
        ],
      }),
    ).toEqual({ error: "broken_capability_bindings" });
    expect(
      saveScenarioConfig(db, {
        ...CUSTOM,
        reviewGates: [
          {
            id: "bad_review",
            label: "Bad review",
            objectIds: ["lesson"],
            requiredBefore: ["missing_object"],
            approvers: [],
            timeoutHours: null,
            autoApproveOnTimeout: false,
            conditions: [],
          },
        ],
      }),
    ).toEqual({ error: "broken_review_gates" });
    expect(
      saveScenarioConfig(db, {
        ...CUSTOM,
        stageGraph: {
          nodes: [{ ...CUSTOM.stageGraph.nodes[0]!, reviewGateId: "missing_review" }],
          edges: [],
        },
      }),
    ).toEqual({ error: "broken_review_gates" });
  });

  it("upserts by id (PUT is idempotent)", () => {
    const db = makeDb();
    saveScenarioConfig(db, CUSTOM);
    saveScenarioConfig(db, { ...CUSTOM, name: "Teaching video v2" });
    const rows = db.select().from(scenarioConfigs).all();
    expect(rows.length).toBe(1);
    expect(rows[0]?.name).toBe("Teaching video v2");
    expect(rows[0]?.objectGraph.objects).toEqual(CUSTOM.objectGraph.objects);
    expect(rows[0]?.stageGraph.nodes[0]?.id).toBe("lesson_video");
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
