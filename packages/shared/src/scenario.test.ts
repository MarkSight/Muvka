/**
 * 场景配置 schema 与工作流对象引用完整性守护（`scenario.ts`、`workflowObject.ts`）。
 *
 * 守护的契约：`ScenarioConfigSchema` 补默认值（未发布的场景 `published: false` 等）；
 * stage id 不得重复，stage 之间的边、对象引用、review gate 引用、能力绑定都必须指向存在的
 * 目标，坏引用要能逐条列出而不是只报「配置不合法」；任务与节点的绑定只在显式声明时命中；
 * 场景 source 有两条路：旧场景按对象图推导（空图按小说流程兼容，非空图看有没有 `novel`），
 * 统一方案按显式 `brief.source` 映射（`idea` → brief，`novel`/`mixed` → novel），不读对象图。
 * fixture 的 id（`my_scene`、`novel` 等）都是固定字面量。
 */
import { describe, expect, it } from "vitest";
import {
  SCENARIO_ID_RE,
  ScenarioConfigSchema,
  ScenarioConfigUpdateSchema,
  findDuplicateStageIds,
  scenarioSourceKind,
  scenarioSourceKindForPlanSource,
} from "./scenario.js";
import {
  findBrokenCapabilityBindings,
  findBrokenNodeReviewGateReferences,
  findBrokenObjectRelations,
  findBrokenReviewGateReferences,
  findBrokenStageEdges,
  findBrokenStageObjectReferences,
  findUnknownObjectIds,
  resolveWorkflowTaskBinding,
  workflowTaskBindingCandidates,
} from "./workflowObject.js";

describe("ScenarioConfigSchema", () => {
  it("accepts a full config and applies defaults", () => {
    const parsed = ScenarioConfigSchema.parse({ id: "my_scene", name: "My scene" });
    expect(parsed.published).toBe(false);
    expect(parsed.stages).toEqual([]);
    expect(parsed.skills).toEqual([]);
    expect(parsed.rolePrompt).toBeNull();
    expect(parsed.entryStageId).toBeNull();
    expect(parsed.objectGraph).toEqual({ objects: [], relations: [] });
    expect(parsed.stageGraph).toEqual({ nodes: [], edges: [] });
    expect(parsed.capabilityBindings).toEqual([]);
    expect(parsed.reviewGates).toEqual([]);
  });

  it("accepts object workflow fields and defaults them when omitted", () => {
    const parsed = ScenarioConfigSchema.parse({
      id: "course_scene",
      name: "Course",
      objectGraph: {
        objects: ["lesson", "slide", "video_track"],
        relations: [
          { from: "lesson", to: "slide", type: "owns" },
          { from: "slide", to: "video_track", type: "renders_to" },
        ],
      },
      stageGraph: {
        nodes: [
          {
            id: "lesson_script",
            type: "generate",
            label: "Lesson script",
            inputObjects: ["lesson"],
            outputObjects: ["slide"],
            actions: ["generate_text"],
          },
        ],
        edges: [],
      },
      capabilityBindings: [
        {
          nodeId: "lesson_script",
          skillSlots: ["workflow_skill"],
          taskTypes: ["creative_document_generation"],
          providerKinds: ["text"],
        },
      ],
      reviewGates: [
        {
          id: "lesson_review",
          label: "Lesson review",
          objectIds: ["lesson", "slide"],
          requiredBefore: ["video_track"],
        },
      ],
    });
    expect(parsed.objectGraph.objects).toEqual(["lesson", "slide", "video_track"]);
    expect(parsed.stageGraph.nodes[0]?.reviewGateId).toBeNull();
    expect(parsed.capabilityBindings[0]?.providerKinds).toEqual(["text"]);
    expect(parsed.reviewGates[0]?.requiredBefore).toEqual(["video_track"]);
  });

  it("rejects ids that are not snake_case slugs", () => {
    for (const bad of ["My-Scene", "UPPER", "has space", "", "trailing_"]) {
      expect(ScenarioConfigSchema.safeParse({ id: bad, name: "x" }).success).toBe(false);
    }
    expect(SCENARIO_ID_RE.test("scn_0a1b2c")).toBe(true);
  });

  it("rejects an empty name and an oversized role prompt", () => {
    expect(ScenarioConfigSchema.safeParse({ id: "a", name: "" }).success).toBe(false);
    expect(
      ScenarioConfigSchema.safeParse({ id: "a", name: "x", rolePrompt: "p".repeat(8001) }).success,
    ).toBe(false);
  });

  it("update schema omits the id (route provides it)", () => {
    const parsed = ScenarioConfigUpdateSchema.parse({ name: "x" });
    expect("id" in parsed).toBe(false);
  });
});

describe("workflow object graph helpers", () => {
  it("detects unknown object ids and broken references", () => {
    const graph = {
      objects: ["lesson", "not_real"],
      relations: [
        { from: "lesson", to: "slide", type: "owns" as const },
        { from: "not_real", to: "lesson", type: "references" as const },
      ],
    };
    const stageGraph = {
      nodes: [
        {
          id: "lesson_script",
          type: "generate" as const,
          label: "Lesson script",
          inputObjects: ["lesson"],
          outputObjects: ["slide"],
          actions: ["generate_text" as const],
          reviewGateId: null,
          parallel: false,
          when: null,
        },
      ],
      edges: [{ from: "lesson_script", to: "missing_node", condition: null }],
    };
    expect(findUnknownObjectIds(graph)).toEqual(["not_real"]);
    expect(findBrokenObjectRelations(graph)).toEqual([
      { from: "lesson", to: "slide", type: "owns" },
    ]);
    expect(findBrokenStageObjectReferences(graph, stageGraph)).toEqual([
      { nodeId: "lesson_script", objectId: "slide", field: "outputObjects" },
    ]);
    expect(findBrokenStageEdges(stageGraph)).toEqual([
      { from: "lesson_script", to: "missing_node", condition: null },
    ]);
    expect(
      findBrokenCapabilityBindings(stageGraph, [
        { nodeId: "missing_node", skillSlots: [], taskTypes: [], providerKinds: [] },
      ]),
    ).toEqual([{ nodeId: "missing_node", skillSlots: [], taskTypes: [], providerKinds: [] }]);
    expect(
      findBrokenReviewGateReferences(graph, [
        {
          id: "review",
          label: "Review",
          objectIds: ["lesson"],
          requiredBefore: ["slide"],
          approvers: [],
          timeoutHours: null,
          autoApproveOnTimeout: false,
          conditions: [],
        },
      ]),
    ).toEqual([{ gateId: "review", objectId: "slide", field: "requiredBefore" }]);
    expect(findBrokenNodeReviewGateReferences(stageGraph, [])).toEqual([]);
    expect(
      findBrokenNodeReviewGateReferences(
        {
          ...stageGraph,
          nodes: [{ ...stageGraph.nodes[0]!, reviewGateId: "missing_review" }],
        },
        [],
      ),
    ).toEqual([{ ...stageGraph.nodes[0]!, reviewGateId: "missing_review" }]);
  });

  it("resolves task bindings by task type, object, and provider", () => {
    const model = {
      objectGraph: {
        objects: ["script_episode", "video_track", "review_note"],
        relations: [],
      },
      stageGraph: {
        nodes: [
          {
            id: "script_node",
            type: "generate" as const,
            label: "Script",
            inputObjects: [],
            outputObjects: ["script_episode"],
            actions: ["generate_text" as const],
            reviewGateId: "script_review",
            parallel: false,
            when: null,
          },
          {
            id: "video_node",
            type: "generate" as const,
            label: "Video",
            inputObjects: ["script_episode"],
            outputObjects: ["video_track"],
            actions: ["generate_media" as const],
            reviewGateId: "video_review",
            parallel: false,
            when: null,
          },
        ],
        edges: [{ from: "script_node", to: "video_node", condition: null }],
      },
      capabilityBindings: [
        {
          nodeId: "script_node",
          skillSlots: ["script_skill"],
          taskTypes: ["creative_document_generation"],
          providerKinds: ["text" as const],
        },
        {
          nodeId: "video_node",
          skillSlots: ["video_skill"],
          taskTypes: ["video_generation"],
          providerKinds: ["video" as const],
        },
      ],
      reviewGates: [
        {
          id: "script_review",
          label: "Script review",
          objectIds: ["script_episode"],
          requiredBefore: [],
          approvers: [],
          timeoutHours: null,
          autoApproveOnTimeout: false,
          conditions: [],
        },
        {
          id: "video_review",
          label: "Video review",
          objectIds: ["video_track"],
          requiredBefore: [],
          approvers: [],
          timeoutHours: null,
          autoApproveOnTimeout: false,
          conditions: [],
        },
      ],
    };

    expect(workflowTaskBindingCandidates(model, "video_generation")).toHaveLength(1);
    expect(
      resolveWorkflowTaskBinding(model, {
        taskType: "video_generation",
        relatedObjectKind: "video_track",
        providerKind: "video",
      })?.node.id,
    ).toBe("video_node");
    expect(
      resolveWorkflowTaskBinding(model, {
        taskType: "video_generation",
        relatedObjectKind: "review_note",
        providerKind: "video",
      }),
    ).toBeNull();
    expect(
      resolveWorkflowTaskBinding(model, {
        taskType: "video_generation",
        relatedObjectKind: "video_track",
        providerKind: "text",
      }),
    ).toBeNull();
  });
});

describe("findDuplicateStageIds", () => {
  it("returns duplicated stage ids once each", () => {
    expect(
      findDuplicateStageIds([
        { id: "novel", panel: true },
        { id: "assets", panel: false },
        { id: "novel", panel: false },
      ]),
    ).toEqual(["novel"]);
    expect(findDuplicateStageIds([{ id: "novel", panel: true }])).toEqual([]);
  });
});

describe("source kind resolution", () => {
  it("keeps the legacy object-graph inference for legacy scenarios", () => {
    expect(scenarioSourceKind({ objectGraph: { objects: [] } })).toBe("novel");
    expect(scenarioSourceKind({ objectGraph: { objects: ["novel", "script_episode"] } })).toBe(
      "novel",
    );
    expect(scenarioSourceKind({ objectGraph: { objects: ["lesson", "slide"] } })).toBe("brief");
  });

  it("resolves unified plan sources explicitly instead of reading a graph", () => {
    // 同一张图、显式 plan source 不同 → 前置条件不同。
    const graph = { objectGraph: { objects: ["novel"] as string[] } };
    expect(scenarioSourceKind(graph)).toBe("novel");
    expect(scenarioSourceKindForPlanSource("idea")).toBe("brief");
    expect(scenarioSourceKindForPlanSource("novel")).toBe("novel");
    expect(scenarioSourceKindForPlanSource("mixed")).toBe("novel");
  });
});
