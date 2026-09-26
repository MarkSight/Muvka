import { createDb, runMigrations } from "@markartland/db";
import type { ScenarioConfigInput } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { checkProviderPrerequisites, resolveInheritance, saveScenarioConfig } from "./scenarios.js";

/**
 * 场景继承解析的回归测试。
 *
 * 守护的契约：`resolveInheritance` 把子场景的空集合、空字符串与 null 字段从父场景继承，非空字段
 * 用子场景自己的值；`skills` 取各级并集，`rolePrompt` 取最近的非 null 祖先；解析后 `extends` 为
 * null；环形继承和找不到父场景都抛错。
 */

/** 继承用例的父场景 fixture：集合字段都非空，子场景留空时才看得出继承的是谁。 */
const BASE_SCENARIO: ScenarioConfigInput = {
  id: "base_scenario",
  name: "Base Scenario",
  description: "A base scenario",
  icon: "boxes",
  published: true,
  entryStageId: "start",
  stages: [{ id: "novel", panel: true }],
  skills: ["skill_a", "skill_b"],
  rolePrompt: "You are a base assistant.",
  objectGraph: {
    objects: ["project", "document"],
    relations: [{ from: "project", to: "document", type: "owns" }],
  },
  stageGraph: {
    nodes: [
      {
        id: "start",
        type: "input",
        label: "Start",
        inputObjects: [],
        outputObjects: ["document"],
        actions: ["edit"],
        reviewGateId: null,
        parallel: false,
        when: null,
      },
    ],
    edges: [],
  },
  capabilityBindings: [
    {
      nodeId: "start",
      skillSlots: ["workflow_skill"],
      taskTypes: ["creative_document_generation"],
      providerKinds: ["text"],
    },
  ],
  reviewGates: [],
  customObjects: [],
  extends: null,
  parameters: [],
};

describe("resolveInheritance", () => {
  it("returns config as-is when extends is null", () => {
    const configs = new Map<string, ScenarioConfigInput>([["base_scenario", BASE_SCENARIO]]);
    const result = resolveInheritance(BASE_SCENARIO, configs);
    expect(result.id).toBe("base_scenario");
    expect(result.extends).toBeNull();
    expect(result.skills).toEqual(["skill_a", "skill_b"]);
  });

  it("inherits collection fields from base when child is empty", () => {
    const child: ScenarioConfigInput = {
      id: "child_scenario",
      name: "Child",
      description: "A child scenario",
      icon: "star",
      published: false,
      entryStageId: "start",
      stages: [], // 空集合 → 从父继承
      skills: ["skill_c"],
      rolePrompt: null, // null → 从父继承
      objectGraph: { objects: [], relations: [] }, // 空 → 继承
      stageGraph: { nodes: [], edges: [] }, // 空 → 继承
      capabilityBindings: [], // 空 → 继承
      reviewGates: [],
      customObjects: [],
      extends: "base_scenario",
      parameters: [],
    };
    const configs = new Map<string, ScenarioConfigInput>([
      ["base_scenario", BASE_SCENARIO],
      ["child_scenario", child],
    ]);
    const result = resolveInheritance(child, configs);

    // 身份字段取子场景的
    expect(result.id).toBe("child_scenario");
    expect(result.name).toBe("Child");
    expect(result.icon).toBe("star");
    expect(result.published).toBe(false);

    // 从父继承（子场景为空）
    expect(result.stages).toEqual([{ id: "novel", panel: true }]);
    expect(result.objectGraph.objects).toEqual(["project", "document"]);
    expect(result.stageGraph.nodes).toHaveLength(1);
    expect(result.capabilityBindings).toHaveLength(1);

    // skills 取父与子的并集
    expect(result.skills).toContain("skill_a");
    expect(result.skills).toContain("skill_b");
    expect(result.skills).toContain("skill_c");

    // rolePrompt 从父继承（子的为 null）
    expect(result.rolePrompt).toBe("You are a base assistant.");

    // 解析后 extends 为 null
    expect(result.extends).toBeNull();
  });

  it("uses child values when non-empty", () => {
    const child: ScenarioConfigInput = {
      id: "child_scenario",
      name: "Child",
      description: "",
      icon: "boxes",
      published: true,
      entryStageId: "custom_start",
      stages: [{ id: "asset", panel: false }],
      skills: [],
      rolePrompt: "You are a custom assistant.",
      objectGraph: { objects: ["custom_obj"], relations: [] },
      stageGraph: {
        nodes: [
          {
            id: "custom_start",
            type: "generate",
            label: "Custom",
            inputObjects: [],
            outputObjects: ["custom_obj"],
            actions: [],
            reviewGateId: null,
            parallel: false,
            when: null,
          },
        ],
        edges: [],
      },
      capabilityBindings: [],
      reviewGates: [],
      customObjects: [],
      extends: "base_scenario",
      parameters: [],
    };
    const configs = new Map<string, ScenarioConfigInput>([
      ["base_scenario", BASE_SCENARIO],
      ["child_scenario", child],
    ]);
    const result = resolveInheritance(child, configs);

    // 子场景的字段非空，用自己的值
    expect(result.stages).toEqual([{ id: "asset", panel: false }]);
    expect(result.objectGraph.objects).toEqual(["custom_obj"]);
    expect(result.stageGraph.nodes[0]!.id).toBe("custom_start");
    expect(result.rolePrompt).toBe("You are a custom assistant.");
  });

  it("supports multi-level inheritance (A → B → C)", () => {
    const grandparent: ScenarioConfigInput = {
      ...BASE_SCENARIO,
      id: "grandparent",
      skills: ["gp_skill"],
      rolePrompt: "Grandparent prompt",
    };
    const parent: ScenarioConfigInput = {
      id: "parent",
      name: "Parent",
      description: "",
      icon: "boxes",
      published: true,
      entryStageId: "start",
      stages: [],
      skills: ["parent_skill"],
      rolePrompt: null,
      objectGraph: { objects: [], relations: [] },
      stageGraph: { nodes: [], edges: [] },
      capabilityBindings: [],
      reviewGates: [],
      customObjects: [],
      extends: "grandparent",
      parameters: [],
    };
    const child: ScenarioConfigInput = {
      id: "child",
      name: "Child",
      description: "",
      icon: "boxes",
      published: true,
      entryStageId: "start",
      stages: [],
      skills: ["child_skill"],
      rolePrompt: null,
      objectGraph: { objects: [], relations: [] },
      stageGraph: { nodes: [], edges: [] },
      capabilityBindings: [],
      reviewGates: [],
      customObjects: [],
      extends: "parent",
      parameters: [],
    };
    const configs = new Map<string, ScenarioConfigInput>([
      ["grandparent", grandparent],
      ["parent", parent],
      ["child", child],
    ]);
    const result = resolveInheritance(child, configs);

    // skills 取三层并集
    expect(result.skills).toContain("gp_skill");
    expect(result.skills).toContain("parent_skill");
    expect(result.skills).toContain("child_skill");

    // rolePrompt 从祖父继承（父与子都是 null）
    expect(result.rolePrompt).toBe("Grandparent prompt");

    // stages 从祖父继承
    expect(result.stages).toEqual([{ id: "novel", panel: true }]);
  });

  it("throws on circular inheritance (A → B → A)", () => {
    const scenarioA: ScenarioConfigInput = {
      ...BASE_SCENARIO,
      id: "scenario_a",
      extends: "scenario_b",
    };
    const scenarioB: ScenarioConfigInput = {
      ...BASE_SCENARIO,
      id: "scenario_b",
      extends: "scenario_a",
    };
    const configs = new Map<string, ScenarioConfigInput>([
      ["scenario_a", scenarioA],
      ["scenario_b", scenarioB],
    ]);
    expect(() => resolveInheritance(scenarioA, configs)).toThrow(/[Cc]ircular/);
  });

  it("throws on self-inheritance (A → A)", () => {
    const selfRef: ScenarioConfigInput = {
      ...BASE_SCENARIO,
      id: "self_ref",
      extends: "self_ref",
    };
    const configs = new Map<string, ScenarioConfigInput>([["self_ref", selfRef]]);
    expect(() => resolveInheritance(selfRef, configs)).toThrow(/[Cc]ircular/);
  });

  it("throws when base scenario not found", () => {
    const orphan: ScenarioConfigInput = {
      ...BASE_SCENARIO,
      id: "orphan",
      extends: "nonexistent",
    };
    const configs = new Map<string, ScenarioConfigInput>([["orphan", orphan]]);
    expect(() => resolveInheritance(orphan, configs)).toThrow(/[Bb]ase scenario not found/);
  });

  it("preserves parameters from child", () => {
    const child: ScenarioConfigInput = {
      ...BASE_SCENARIO,
      id: "param_child",
      extends: "base_scenario",
      parameters: [
        {
          key: "difficulty",
          type: "enum",
          default: "easy",
          options: ["easy", "hard"],
          label: "Difficulty",
        },
      ],
    };
    const configs = new Map<string, ScenarioConfigInput>([
      ["base_scenario", BASE_SCENARIO],
      ["param_child", child],
    ]);
    const result = resolveInheritance(child, configs);
    expect(result.parameters).toHaveLength(1);
    expect(result.parameters[0]!.key).toBe("difficulty");
  });
});

describe("checkProviderPrerequisites (Phase 4.1)", () => {
  it("returns empty array when scenario has no requiredProviders", () => {
    const db = createDb(":memory:");
    runMigrations(db);
    // 内置 comic_drama 没有 requiredProviders
    const missing = checkProviderPrerequisites(db, "comic_drama", new Set(["text", "image"]));
    expect(missing).toEqual([]);
  });

  it("returns empty array when all required providers are configured", () => {
    const db = createDb(":memory:");
    runMigrations(db);
    // 存一个带 requiredProviders 的场景
    const config: ScenarioConfigInput = {
      id: "test_scenario",
      name: "Test",
      description: "",
      icon: "boxes",
      published: true,
      entryStageId: "agent",
      stages: [{ id: "agent", panel: true }],
      skills: [],
      rolePrompt: null,
      objectGraph: { objects: ["project"], relations: [] },
      stageGraph: { nodes: [], edges: [] },
      capabilityBindings: [],
      reviewGates: [],
      customObjects: [],
      extends: null,
      parameters: [],
      requiredProviders: ["text", "image"],
    };
    saveScenarioConfig(db, config as any);
    const missing = checkProviderPrerequisites(
      db,
      "test_scenario",
      new Set(["text", "image", "video"]),
    );
    expect(missing).toEqual([]);
  });

  it("returns missing providers when some are not configured", () => {
    const db = createDb(":memory:");
    runMigrations(db);
    const config: ScenarioConfigInput = {
      id: "test_scenario2",
      name: "Test 2",
      description: "",
      icon: "boxes",
      published: true,
      entryStageId: "agent",
      stages: [{ id: "agent", panel: true }],
      skills: [],
      rolePrompt: null,
      objectGraph: { objects: ["project"], relations: [] },
      stageGraph: { nodes: [], edges: [] },
      capabilityBindings: [],
      reviewGates: [],
      customObjects: [],
      extends: null,
      parameters: [],
      requiredProviders: ["text", "image", "video", "tts"],
    };
    saveScenarioConfig(db, config as any);
    const missing = checkProviderPrerequisites(db, "test_scenario2", new Set(["text"]));
    expect(missing).toContain("image");
    expect(missing).toContain("video");
    expect(missing).toContain("tts");
    expect(missing).not.toContain("text");
  });

  it("returns empty array for unknown scenario", () => {
    const db = createDb(":memory:");
    runMigrations(db);
    const missing = checkProviderPrerequisites(db, "nonexistent", new Set());
    expect(missing).toEqual([]);
  });
});
