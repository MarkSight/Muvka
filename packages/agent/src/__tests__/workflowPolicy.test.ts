/**
 * `workflowPolicy` 的意图路由与技能可见性契约测试。
 *
 * 两条契约线：
 *   1. 路由：`resolveWorkflowIntent` 的三条路径按优先级短路（`production_v1` → 场景模型 →
 *      内置阶段表），决定 stage/role/completionContract/前置条件与「agent 能不能建任务」；
 *      副作用入口再由 `assertWorkflowSideEffect` 按前置条件与阶段一致性拦截。契约见
 *      `docs/backlogs/2026-09-06-unified-creation/contracts.md` 的 RUN 部分与
 *      `packages/agent/src/workflowPolicy.ts` 文件头。
 *   2. 回归守卫：小说阶段不得注入或调用画风包（`style-*`）。原始失败见
 *      `docs/designs/2026-07-06-技能路由矩阵与可控调用体系.md`（D5 可见性与实施偏离说明）：
 *      画风包当时没有阶段元数据，全部技能进模型索引，写小说时画风包被一并注入。现在由技能的
 *      `markartland.stages` 元数据在 `assertSkillInvocable`/`visibleSkillsForRoute` 里裁决。
 * 已知问题：技能可见性两处用例的意图文本 fixture 是 GBK 误解码产生的乱码，含义已失真
 * （疑为「给这集做生产规划」）；本次只改注释不动 fixture 取值，问题登记在 findings 里。
 */
import { describe, expect, it } from "vitest";
import {
  assertSkillInvocable,
  assertWorkflowSideEffect,
  resolveWorkflowIntent,
  visibleSkillsForRoute,
  visibleTasksForRoute,
} from "../workflowPolicy.js";

describe("workflow policy", () => {
  it("routes explicit media task creation to the matching executable stage", () => {
    expect(
      resolveWorkflowIntent({
        text: "给这个角色生成图片",
        surface: "assets",
        target: { kind: "asset", id: "asset_1" },
        taskType: "asset_image_generation",
      }),
    ).toMatchObject({
      stage: "asset",
      role: "executor",
      completionContract: "task_enqueue",
      taskCreatableByAgent: true,
      missingPrerequisites: [],
    });
  });

  it("keeps prompt generation out of direct agent task creation", () => {
    expect(
      resolveWorkflowIntent({
        text: "重新生成这条视频提示词",
        surface: "production",
        target: { kind: "video_track", id: "trk_1" },
        taskType: "prompt_generation",
      }),
    ).toMatchObject({
      stage: "video",
      completionContract: "task_enqueue",
      taskCreatableByAgent: false,
    });
  });

  it("routes a storyboard action before using the shared episode target as scope", () => {
    expect(
      resolveWorkflowIntent({
        text: "给这一集生成分镜",
        surface: "production",
      }),
    ).toMatchObject({
      stage: "storyboard",
      missingPrerequisites: ["scriptEpisodeId"],
    });
  });

  it("routes review wording to supervisor output instead of task creation", () => {
    expect(
      resolveWorkflowIntent({
        text: "检查这一集分镜和资产是否一致",
        surface: "production",
        target: { kind: "script_episode", id: "ep_1" },
      }),
    ).toMatchObject({
      stage: "storyboard",
      role: "supervisor",
      completionContract: "review_report",
      taskCreatableByAgent: false,
    });
  });

  it("keeps a shared script episode target scoped to the action-selected stage", () => {
    const target = { kind: "script_episode", id: "ep_1" };
    expect(
      resolveWorkflowIntent({ text: "规划本集制作", surface: "production", target }).stage,
    ).toBe("production");
    expect(
      resolveWorkflowIntent({ text: "生成本集分镜", surface: "production", target }).stage,
    ).toBe("storyboard");
    expect(
      resolveWorkflowIntent({ text: "生成本集视频", surface: "production", target }).stage,
    ).toBe("video");
  });

  it("uses task type, state summary, and provider capability as deterministic route evidence", () => {
    const route = resolveWorkflowIntent({
      text: "开始生成",
      surface: "production",
      target: { kind: "script_episode", id: "ep_1" },
      taskType: "storyboard_image_generation",
      availableState: ["storyboards", "scriptEpisodeId"],
      capabilities: { textModelAvailable: false, taskTypes: ["storyboard_image_generation"] },
    });

    expect(route.stage).toBe("storyboard");
    expect(route.evidence).toContain("task:storyboard_image_generation");
    expect(route.missingPrerequisites).toContain("storyboard_assets");
    expect(route.missingPrerequisites).toContain("text_model");
    expect(route.taskCreatableByAgent).toBe(false);
  });

  it("rejects side effects before execution when prerequisites or route task scope disagree", () => {
    const missing = resolveWorkflowIntent({ text: "生成分镜", surface: "production" });
    expect(assertWorkflowSideEffect(missing, { kind: "state_write" })).toMatchObject({
      ok: false,
      error: { code: "workflow_prerequisite_missing", missing: ["scriptEpisodeId"] },
    });

    const production = resolveWorkflowIntent({
      text: "规划本集制作",
      surface: "production",
      target: { kind: "script_episode", id: "ep_1" },
    });
    expect(
      assertWorkflowSideEffect(production, {
        kind: "task_enqueue",
        taskType: "video_generation",
      }),
    ).toMatchObject({ ok: false, error: { code: "workflow_task_wrong_stage" } });
  });

  it("filters visible skills by explicit workflow metadata", () => {
    const route = resolveWorkflowIntent({
      text: "缁欒繖闆嗗仛鐢熶骇瑙勫垝",
      surface: "production",
      target: { kind: "script_episode", id: "ep_1" },
    });
    const visible = visibleSkillsForRoute(route, [
      {
        name: "production-plan",
        description: "Plan production",
        execution: "inject",
        instructions: "",
        markartland: { stage: "production", roles: ["planner"], skillKind: "planner" },
        enabled: true,
        version: 1,
      },
      {
        name: "script-write",
        description: "Write script",
        execution: "inject",
        instructions: "",
        markartland: { stage: "script", roles: ["executor"], skillKind: "executor" },
        allowedTools: ["write_project_state"],
        enabled: true,
        version: 1,
      },
    ]);

    expect(visible).toEqual([{ name: "production-plan", description: "Plan production" }]);
  });

  it("keeps internal task types out of the route-visible agent task catalog", () => {
    const route = resolveWorkflowIntent({
      text: "给这个角色生成图像",
      surface: "assets",
      target: { kind: "asset", id: "asset_1" },
    });

    expect(visibleTasksForRoute(route)).toContain("asset_image_generation");
    expect(visibleTasksForRoute(route)).not.toContain("prompt_generation");
    expect(visibleTasksForRoute(route)).not.toContain("export");
  });

  it("returns recoverable skill policy errors for wrong-stage model invocations", () => {
    const route = resolveWorkflowIntent({
      text: "缁欒繖闆嗗仛鐢熶骇瑙勫垝",
      surface: "production",
      target: { kind: "script_episode", id: "ep_1" },
    });

    expect(
      assertSkillInvocable(route, {
        name: "script-write",
        description: "Write script",
        execution: "inject",
        instructions: "",
        markartland: { stage: "script", roles: ["executor"], skillKind: "executor" },
        allowedTools: ["write_project_state"],
        enabled: true,
        version: 1,
      }),
    ).toEqual({
      ok: false,
      error: { code: "wrong_stage", skillName: "script-write" },
    });
  });

  it("keeps disabled, overview, and model-invocation-disabled skills out of visibility", () => {
    const route = resolveWorkflowIntent({
      text: "生成这一集的分镜提示词",
      surface: "production",
      target: { kind: "script_episode", id: "ep_1" },
    });
    const skills = [
      {
        name: "storyboard-prompt-techniques",
        description: "Advanced visual prompt techniques",
        execution: "inject" as const,
        instructions: "",
        markartland: {
          stages: ["production", "storyboard"] as const,
          roles: ["planner", "executor"] as const,
          skillKind: "constraint" as const,
        },
        allowedTools: ["read_skill_resource"],
        enabled: true,
        version: 1,
      },
      {
        name: "disabled-reference",
        description: "Disabled imported reference",
        execution: "inject" as const,
        instructions: "",
        allowedTools: ["read_skill_resource"],
        enabled: false,
        version: 1,
      },
      {
        name: "overview-pack",
        description: "Overview package",
        execution: "inject" as const,
        instructions: "",
        allowedTools: ["invoke_skill"],
        enabled: true,
        version: 1,
        isOverview: true,
      },
      {
        name: "knowledge-pack",
        description: "Read-only provider knowledge",
        execution: "inject" as const,
        instructions: "",
        allowedTools: ["read_skill_resource"],
        enabled: true,
        version: 1,
        disableModelInvocation: true,
      },
    ];

    expect(visibleSkillsForRoute(route, skills).map((skill) => skill.name)).toEqual([
      "storyboard-prompt-techniques",
    ]);
    expect(assertSkillInvocable(route, skills[1]!)).toMatchObject({
      ok: false,
      error: { code: "skill_disabled" },
    });
    expect(assertSkillInvocable(route, skills[2]!)).toMatchObject({
      ok: false,
      error: { code: "overview_skill" },
    });
    expect(assertSkillInvocable(route, skills[3]!)).toMatchObject({
      ok: false,
      error: { code: "model_invocation_disabled" },
    });
  });
});

describe("regression: 小说阶段不得注入画风/制作技能（20260706-技能路由矩阵与可控调用体系）", () => {
  // 用户原话：「在编写小说时候，画面风格 skill 被注入了，这根本就不需要。」
  // 根因：画风包无阶段元数据，全 43 技能进模型索引且硬分发契约要求匹配即调用。
  // 修复：style-* 声明 markartland.stages=[production,asset,storyboard]；chat 面
  // assertSkillInvocable 在 novel 阶段对其返回 wrong_stage（负分支）。
  // 回归契约与背景见 docs/designs/2026-07-06-技能路由矩阵与可控调用体系.md（D5 及实施偏离说明）。
  /** 画风包 fixture：声明三个阶段，novel 阶段不可见、不可调用。 */
  const stylePack = {
    name: "style-2-d-flat-design",
    description: "Director art style pack for 2D flat design.",
    execution: "inject" as const,
    instructions: "",
    markartland: {
      stages: ["production", "asset", "storyboard"] as const,
      skillKind: "constraint" as const,
    },
    allowedTools: ["read_skill_resource"],
    enabled: true,
    version: 1,
  };
  /** 小说写作技能 fixture：只有 novel 阶段，用来验证正分支与索引过滤。 */
  const novelSkill = {
    name: "novel-chapter-writing",
    description: "Write the next novel chapter.",
    execution: "inject" as const,
    instructions: "",
    markartland: {
      stage: "novel" as const,
      roles: ["planner" as const, "executor" as const],
      skillKind: "executor" as const,
    },
    allowedTools: ["write_project_state"],
    enabled: true,
    version: 1,
  };

  it("负分支：小说阶段激活画风包被拒（wrong_stage）", () => {
    const route = resolveWorkflowIntent({ text: "帮我编写小说的第四个章节", surface: "novel" });
    expect(route.stage).toBe("novel");
    expect(assertSkillInvocable(route, stylePack)).toEqual({
      ok: false,
      error: { code: "wrong_stage", skillName: "style-2-d-flat-design" },
    });
    // 且画风包不进小说阶段的模型可见技能索引。
    expect(visibleSkillsForRoute(route, [stylePack, novelSkill]).map((s) => s.name)).toEqual([
      "novel-chapter-writing",
    ]);
  });

  it("正分支：小说阶段激活小说写作技能放行；制作阶段激活画风包放行（多阶段归属）", () => {
    const novelRoute = resolveWorkflowIntent({
      text: "帮我编写小说的第四个章节",
      surface: "novel",
    });
    expect(assertSkillInvocable(novelRoute, novelSkill)).toMatchObject({ ok: true });

    const productionRoute = resolveWorkflowIntent({
      text: "生成这一集的资产",
      surface: "production",
      target: { kind: "script_episode", id: "ep_1" },
    });
    expect(assertSkillInvocable(productionRoute, stylePack)).toMatchObject({ ok: true });
    expect(
      visibleSkillsForRoute(productionRoute, [stylePack, novelSkill]).map((s) => s.name),
    ).toContain("style-2-d-flat-design");
  });
});

describe("production_v1 dispatch", () => {
  it("never demands novel or episode documents on the unified run path", () => {
    // 同样一句分镜表述：legacy 模式要求 `scriptEpisodeId`，`production_v1` 下改成运行级前置 `runId`。
    expect(
      resolveWorkflowIntent({
        text: "给这一集生成分镜",
        surface: "production",
        executionMode: "production_v1",
      }),
    ).toMatchObject({
      stage: "storyboard",
      missingPrerequisites: ["runId"],
    });

    // 原创（idea 来源）委托没有小说章节也不拦：`production_v1` 按 brief/plan 判前置。
    expect(
      resolveWorkflowIntent({
        text: "根据项目创意生成图片",
        surface: "assets",
        target: { kind: "asset", id: "asset_1" },
        taskType: "asset_image_generation",
        executionMode: "production_v1",
      }),
    ).toMatchObject({
      stage: "asset",
      missingPrerequisites: [],
      taskCreatableByAgent: true,
    });
  });

  it("keeps run advancement out of agent task creation", () => {
    expect(
      resolveWorkflowIntent({
        text: "推进当前生产运行",
        surface: "production",
        target: { kind: "production_run", id: "run_1" },
        taskType: "production_operation",
        executionMode: "production_v1",
      }),
    ).toMatchObject({
      completionContract: "task_enqueue",
      taskCreatableByAgent: false,
    });
  });

  it("marks the execution mode in evidence and preserves legacy routing by default", () => {
    expect(
      resolveWorkflowIntent({
        text: "生成分镜",
        surface: "production",
        executionMode: "production_v1",
      }).evidence,
    ).toContain("executionMode:production_v1");
    // 不传模式时仍走 legacy：分集前置不变。
    expect(
      resolveWorkflowIntent({ text: "给这一集生成分镜", surface: "production" })
        .missingPrerequisites,
    ).toEqual(["scriptEpisodeId"]);
  });
});
