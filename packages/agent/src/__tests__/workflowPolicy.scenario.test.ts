/**
 * 场景模型（`scenarioModel`）驱动的路由契约测试：传入场景时按场景的对象/阶段/能力绑定解析，
 * 不传或传空时与内置阶段表逐字段一致。
 *
 * 两个场景 fixture（video_course、ad_series）都是手写的最小模型，用来分别固定四条匹配路径：
 * 任务类型（`capabilityBindings.taskTypes`）、节点标签文本、输出对象名文本、`target.kind`。
 * 守护的契约：
 *   1. 场景命中时 stage 取 `scn:<nodeId>`，证据里记 `scenario_intent:<nodeId>`；
 *   2. 没有场景节点命中就回落到内置阶段表，不报错；
 *   3. `scenarioModel` 为 `null`/`undefined` 与完全不传的结果 `toEqual`；
 *   4. `availableState` 缺场景节点的输入对象时记进 `missingPrerequisites` 并禁止 agent 建任务。
 */
import type { ScenarioWorkflowModel } from "@muvka/shared";
import { describe, expect, it } from "vitest";
import { assertSkillInvocable, resolveWorkflowIntent } from "../workflowPolicy.js";

/** 视频课程场景的最小模型：课程大纲 → 课程计划 → 课程视频，两个生成节点各绑一种任务类型。 */
const VIDEO_COURSE_MODEL: ScenarioWorkflowModel = {
  objectGraph: {
    objects: ["project", "lesson", "slide", "instructor_avatar", "video_track"],
    relations: [{ from: "project", to: "lesson", type: "owns" }],
  },
  stageGraph: {
    nodes: [
      {
        id: "course_outline",
        type: "input",
        label: "Course outline",
        inputObjects: [],
        outputObjects: ["lesson"],
        actions: ["edit"],
        reviewGateId: null,
        parallel: false,
        when: null,
      },
      {
        id: "lesson_plan",
        type: "generate",
        label: "Lesson plan",
        inputObjects: ["lesson"],
        outputObjects: ["slide"],
        actions: ["generate_text"],
        reviewGateId: null,
        parallel: false,
        when: null,
      },
      {
        id: "lesson_video",
        type: "generate",
        label: "Lesson video",
        inputObjects: ["slide", "instructor_avatar"],
        outputObjects: ["video_track"],
        actions: [],
        reviewGateId: null,
        parallel: false,
        when: null,
      },
    ],
    edges: [
      { from: "course_outline", to: "lesson_plan", condition: null },
      { from: "lesson_plan", to: "lesson_video", condition: null },
    ],
  },
  capabilityBindings: [
    {
      nodeId: "lesson_plan",
      skillSlots: ["workflow_skill"],
      taskTypes: ["creative_document_generation"],
      providerKinds: ["text"],
    },
    {
      nodeId: "lesson_video",
      skillSlots: ["general_technique"],
      taskTypes: ["video_generation"],
      providerKinds: ["video"],
    },
  ],
  reviewGates: [],
};

/** 广告系列场景的最小模型：简报输入 → 概念生成，只有一个文本生成节点。 */
const AD_SERIES_MODEL: ScenarioWorkflowModel = {
  objectGraph: {
    objects: ["project", "product", "selling_point", "campaign_concept", "video_track"],
    relations: [{ from: "project", to: "product", type: "owns" }],
  },
  stageGraph: {
    nodes: [
      {
        id: "brief_input",
        type: "input",
        label: "Brief input",
        inputObjects: [],
        outputObjects: ["product", "selling_point"],
        actions: ["edit"],
        reviewGateId: null,
        parallel: false,
        when: null,
      },
      {
        id: "concept_generate",
        type: "generate",
        label: "Concept generation",
        inputObjects: ["product", "selling_point"],
        outputObjects: ["campaign_concept"],
        actions: [],
        reviewGateId: null,
        parallel: false,
        when: null,
      },
    ],
    edges: [{ from: "brief_input", to: "concept_generate", condition: null }],
  },
  capabilityBindings: [
    {
      nodeId: "concept_generate",
      skillSlots: ["workflow_skill", "genre_pack"],
      taskTypes: ["creative_document_generation"],
      providerKinds: ["text"],
    },
  ],
  reviewGates: [],
};

describe("resolveWorkflowIntent with scenarioModel", () => {
  it("allows a shared production skill at a production scenario node", () => {
    const route = {
      stage: "scn:production_plan",
      surface: "production",
      role: "executor",
      allowedTaskTypes: ["creative_document_generation"],
      missingPrerequisites: [],
      completionContract: "state_write",
      taskCreatableByAgent: false,
      evidence: [],
    } as Parameters<typeof assertSkillInvocable>[0];
    const skill = {
      name: "director-plan",
      description: "Plan production",
      execution: "inject",
      instructions: "Plan production.",
      muvka: { stage: "production", role: "executor", skillKind: "executor" },
      allowedTools: ["write_project_state"],
      enabled: true,
      version: 1,
    } as Parameters<typeof assertSkillInvocable>[1];

    expect(assertSkillInvocable(route, skill)).toMatchObject({ ok: true });
  });

  describe("task type routing via capabilityBindings", () => {
    it("routes creative_document_generation to lesson_plan node in video_course", () => {
      const route = resolveWorkflowIntent({
        text: "生成课程计划",
        taskType: "creative_document_generation",
        scenarioModel: VIDEO_COURSE_MODEL,
      });
      expect(route.stage).toBe("scn:lesson_plan");
      expect(route.allowedTaskTypes).toContain("creative_document_generation");
      expect(route.evidence[0]).toBe("task:creative_document_generation");
    });

    it("routes video_generation to lesson_video node in video_course", () => {
      const route = resolveWorkflowIntent({
        text: "生成课程视频",
        taskType: "video_generation",
        scenarioModel: VIDEO_COURSE_MODEL,
      });
      expect(route.stage).toBe("scn:lesson_video");
      expect(route.allowedTaskTypes).toContain("video_generation");
    });
  });

  describe("text matching to scenario nodes", () => {
    it("matches text containing node label to scenario node", () => {
      const route = resolveWorkflowIntent({
        text: "I want to see the Course outline",
        scenarioModel: VIDEO_COURSE_MODEL,
      });
      expect(route.stage).toBe("scn:course_outline");
      expect(route.evidence[0]).toBe("scenario_intent:course_outline");
    });

    it("matches text containing object name to scenario node", () => {
      const route = resolveWorkflowIntent({
        text: "please generate the slide content",
        scenarioModel: VIDEO_COURSE_MODEL,
      });
      // `slide` 是 lesson_plan 节点的输出对象，因此按对象名命中该节点。
      expect(route.stage).toBe("scn:lesson_plan");
    });
  });

  describe("target kind matching", () => {
    it("matches target kind to scenario node output", () => {
      const route = resolveWorkflowIntent({
        text: "生成内容",
        target: { kind: "slide" },
        scenarioModel: VIDEO_COURSE_MODEL,
      });
      expect(route.stage).toBe("scn:lesson_plan");
    });
  });

  describe("fallback to builtin routing", () => {
    it("falls back to builtin when no scenario node matches", () => {
      const route = resolveWorkflowIntent({
        text: "查看项目状态",
        scenarioModel: VIDEO_COURSE_MODEL,
      });
      // 没有场景节点匹配「项目」这类文本，回落到内置阶段表的 project。
      expect(route.stage).toBe("project");
    });
  });

  describe("ad_series scenario routing", () => {
    it("routes to concept_generate via task type", () => {
      const route = resolveWorkflowIntent({
        text: "生成广告概念",
        taskType: "creative_document_generation",
        scenarioModel: AD_SERIES_MODEL,
      });
      expect(route.stage).toBe("scn:concept_generate");
    });

    it("matches Brief input label", () => {
      const route = resolveWorkflowIntent({
        text: "Let's start with the Brief input",
        scenarioModel: AD_SERIES_MODEL,
      });
      expect(route.stage).toBe("scn:brief_input");
    });
  });
});

describe("resolveWorkflowIntent without scenarioModel (builtin behavior unchanged)", () => {
  it("routes 章节 text to novel stage", () => {
    const route = resolveWorkflowIntent({ text: "写第一章章节内容" });
    expect(route.stage).toBe("novel");
  });

  it("routes 分镜 text to storyboard stage", () => {
    const route = resolveWorkflowIntent({ text: "生成分镜图" });
    expect(route.stage).toBe("storyboard");
  });

  it("routes chapter_writing task to novel stage", () => {
    const route = resolveWorkflowIntent({
      text: "写章节",
      taskType: "chapter_writing",
    });
    expect(route.stage).toBe("novel");
    expect(route.allowedTaskTypes).toContain("chapter_writing");
  });

  it("routes assets surface to asset stage", () => {
    const route = resolveWorkflowIntent({
      text: "管理资产",
      surface: "assets",
    });
    expect(route.stage).toBe("asset");
  });

  it("behavior is identical when scenarioModel is null", () => {
    const withNull = resolveWorkflowIntent({ text: "写第一章章节内容", scenarioModel: null });
    const without = resolveWorkflowIntent({ text: "写第一章章节内容" });
    expect(withNull).toEqual(without);
  });

  it("behavior is identical when scenarioModel is undefined", () => {
    const withUndefined = resolveWorkflowIntent({
      text: "写第一章章节内容",
      scenarioModel: undefined,
    });
    const without = resolveWorkflowIntent({ text: "写第一章章节内容" });
    expect(withUndefined).toEqual(without);
  });
});

describe("missingPrerequisites for scenario stages", () => {
  it("reports missing input objects when availableState is provided", () => {
    const route = resolveWorkflowIntent({
      text: "生成课程计划",
      taskType: "creative_document_generation",
      scenarioModel: VIDEO_COURSE_MODEL,
      availableState: ["project"], // 缺 lesson，应报前置缺失
    });
    expect(route.missingPrerequisites).toContain("lesson");
    expect(route.taskCreatableByAgent).toBe(false);
  });

  it("allows task creation when prerequisites are met", () => {
    const route = resolveWorkflowIntent({
      text: "生成课程视频",
      taskType: "video_generation",
      scenarioModel: VIDEO_COURSE_MODEL,
      availableState: ["slide", "instructor_avatar"],
    });
    expect(route.missingPrerequisites).toEqual([]);
    expect(route.taskCreatableByAgent).toBe(true);
  });
});

describe("regression: 共享提示词任务按目标选择场景节点（2026-10-20）", () => {
  // 复盘：docs/fixlog/2026-10-20-agent-server-prompt-delegation.md。
  const model: ScenarioWorkflowModel = {
    ...VIDEO_COURSE_MODEL,
    stageGraph: {
      nodes: [
        {
          ...VIDEO_COURSE_MODEL.stageGraph.nodes[0]!,
          id: "consumer",
          inputObjects: ["asset"],
          outputObjects: ["storyboard"],
        },
        {
          ...VIDEO_COURSE_MODEL.stageGraph.nodes[0]!,
          id: "producer",
          inputObjects: [],
          outputObjects: ["asset"],
        },
        {
          ...VIDEO_COURSE_MODEL.stageGraph.nodes[0]!,
          id: "video",
          inputObjects: ["storyboard"],
          outputObjects: ["video_track"],
        },
      ],
      edges: [],
    },
    capabilityBindings: ["consumer", "producer", "video"].map((nodeId) => ({
      nodeId,
      skillSlots: [],
      taskTypes: ["prompt_generation"],
      providerKinds: ["text"],
    })),
  };
  it.each([
    ["asset", "producer"],
    ["storyboard", "consumer"],
    ["video_track", "video"],
  ])("%s 优先取生产节点 %s", (kind, nodeId) => {
    const route = resolveWorkflowIntent({
      text: "",
      target: { kind, id: "target" },
      taskType: "prompt_generation",
      scenarioModel: model,
    });
    expect(route.stage).toBe(`scn:${nodeId}`);
    expect(route.evidence).toContain("task:prompt_generation");
    expect(route.evidence).toContain("targetId:target");
  });
});
