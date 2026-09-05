import { join } from "node:path";
import {
  type MarkArtLandDb,
  assets,
  createDb,
  projects,
  providerConfigs,
  runMigrations,
  users,
} from "@markartland/db";
import { describe, expect, it } from "vitest";
import {
  FlowGuardPromptPrerequisiteError,
  assertPromptPrerequisites,
  buildFlowGuardRules,
  flowGuardRules,
  resolveFlowGuardSkillCandidates,
} from "./flowGuardConfig";
import { resolveObjectPrompt } from "./promptGeneration";

function makeDb(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(db, join(process.cwd(), "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "h", locale: "zh", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "prj_1",
      userId: "usr_1",
      name: "FlowGuard fixture",
      artStyle: "2d_flat_design",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(providerConfigs)
    .values([
      {
        id: "pc_text",
        providerId: "openai-compatible",
        enabled: true,
        inputValues: { baseUrl: "http://127.0.0.1:1", apiKey: "test" },
        enabledModels: ["custom"],
      },
      {
        id: "pc_image",
        providerId: "generic-image",
        enabled: true,
        inputValues: {},
        enabledModels: ["default"],
      },
    ])
    .run();
  db.insert(assets)
    .values({
      id: "ast_character",
      projectId: "prj_1",
      type: "character",
      name: "王自如",
      description: "27岁厨师，穿越到2077年。",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

describe("FlowGuard prompt prerequisite config", () => {
  it("declares the storyboard-table agent route and character asset prompt route", () => {
    expect(flowGuardRules.map((rule) => rule.id)).toEqual(
      expect.arrayContaining(["agent.storyboard_table", "prompt.asset.character"]),
    );
  });

  it("adds project genre and art style skill expectations to agent FlowGuard rules", () => {
    // 等价 golden：候选改经技能路由矩阵解析后，内置行必须给出与原字符串派生
    // 完全相同的技能名（genre_pack / style_pack slot）。
    const rules = buildFlowGuardRules(
      resolveFlowGuardSkillCandidates(makeDb(), {
        genre: "sweet_romance_novel",
        artStyle: "realpeople_modern_city",
      }),
    );
    const skeleton = rules.find((rule) => rule.id === "agent.story_skeleton");
    const director = rules.find((rule) => rule.id === "agent.director_plan");

    expect(skeleton?.requireSkillGroups).toContainEqual(["genre-sweet-romance-novel"]);
    expect(director?.requireSkillGroups).toContainEqual(["style-realpeople-modern-city"]);
    expect(director?.rejectSkillPatterns?.[0]?.allowed).toContain("style-realpeople-modern-city");
  });

  it("routes ad-series skeleton work through the campaign blueprint skill", () => {
    const rules = buildFlowGuardRules({
      projectType: "ad_series",
      genreSkills: ["genre-comedy-humor"],
      styleSkills: [],
    });
    const skeleton = rules.find((rule) => rule.id === "agent.story_skeleton");

    expect(skeleton?.requireAnySkill).toEqual(["ad-campaign-blueprint"]);
    expect(skeleton?.requireSkillGroups).toContainEqual(["ad-campaign-blueprint"]);
    expect(skeleton?.instruction).toContain('skill_name="ad-campaign-blueprint"');
  });

  it("passes a character asset prompt only when style skill, character section, and image profile are present", () => {
    const db = makeDb();
    const resolved = resolveObjectPrompt(db, "prj_1", { kind: "asset", id: "ast_character" });

    expect(() => assertPromptPrerequisites(resolved)).not.toThrow();
  });

  it("rejects a character asset prompt manifest missing the character style section", () => {
    const db = makeDb();
    const resolved = resolveObjectPrompt(db, "prj_1", { kind: "asset", id: "ast_character" });
    const broken = {
      ...resolved,
      manifest: {
        ...resolved.manifest,
        nodes: resolved.manifest.nodes.filter((node) => node.id !== "style_section"),
      },
    };

    expect(() => assertPromptPrerequisites(broken)).toThrow(FlowGuardPromptPrerequisiteError);
  });
});
