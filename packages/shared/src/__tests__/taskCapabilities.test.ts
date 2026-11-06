/**
 * 任务类型能力表守护（`taskCapabilities.ts`）：哪种任务能被谁创建、还开着没有。
 *
 * 守护的契约：真实产品动作（出图、出视频、配音等）允许 agent_tool 创建；
 * `prompt_generation` 只能走 standard_prompt_service，agent 直接建会得到
 * `wrong_entrypoint`；`video_prompt_generation` 是 legacy（只用于排空旧任务），新建被
 * `legacy_task_type` 拒绝；`export` 与 `native_av_generation` 在本 build 里 disabled。
 * 判定理由：没有创建路径的任务（`image_flow_generation` 没有插入 `image_flows` 行的入口，
 * 入队只会「not found」）以及没有 worker 的 Phase-1.2 场景阶段（行会永远卡在 `pending`）
 * 必须保持关闭，宁可在入口拒绝，也不让任务排到队列里烂掉。
 * fixture 的 task type 字面量与 id 都是固定值。
 */
import { describe, expect, it } from "vitest";
import { TaskType } from "../enums.js";
import {
  HOST_RESUMABLE_TASK_TYPES,
  SCENARIO_TASK_TYPES_WITHOUT_WORKER,
  allTaskCapabilities,
  assertTaskCreatable,
  isHostResumableTaskType,
  modelKindForTask,
  readHostRecoveryMarker,
  taskAvailability,
  taskCapability,
} from "../taskCapabilities.js";

describe("task capabilities", () => {
  it("defines one capability for every TaskType", () => {
    const capabilities = allTaskCapabilities();

    expect(capabilities.map((capability) => capability.type).sort()).toEqual(
      TaskType.options.slice().sort(),
    );
  });

  it("regression: owns the model kind for every TaskType and resolves target-specific prompts", () => {
    const expected = {
      creative_document_generation: "text",
      story_bible_generation: "text",
      chapter_outline_generation: "text",
      chapter_writing: "text",
      chapter_event_extraction: "text",
      asset_extraction: "text",
      asset_feature_extraction: "text",
      prompt_generation: "text",
      asset_image_generation: "image",
      derived_asset_generation: "image",
      storyboard_image_generation: "image",
      image_flow_generation: "image",
      video_prompt_generation: "video",
      video_generation: "video",
      creation_generation: null,
      native_av_generation: "video",
      video_lipsync: "video",
      video_composite: null,
      delivery_gate_check: null,
      delivery_assembly: null,
      voice_binding: "tts",
      voice_clone_prepare: "tts",
      voice_design: "tts",
      tts_generation: "tts",
      export: null,
      lesson_plan_generation: null,
      slide_generation: null,
      sound_recipe_render: null,
      avatar_generation: null,
      concept_generation: null,
      variant_generation: null,
      level_generation: null,
      gameplay_capture: null,
      branch_design_generation: null,
      branch_assembly: null,
      production_operation: null,
      image_refinement: "image",
      image_grid_split: null,
      reference_breakdown: "text",
      speech_transcription: "transcription",
      project_archive_import: null,
      media_compat_preview: null,
      provider_trial: null,
      audio_candidate_edit: null,
    } as const;

    expect(
      Object.fromEntries(
        allTaskCapabilities().map((capability) => [capability.type, capability.modelKind]),
      ),
    ).toEqual(expected);
    expect(modelKindForTask({ type: "prompt_generation", relatedObjectKind: "video_track" })).toBe(
      "video",
    );
    expect(modelKindForTask({ type: "prompt_generation", relatedObjectKind: "asset" })).toBe(
      "text",
    );
    expect(modelKindForTask({ type: "future_task" })).toBeNull();
  });

  it("allows agent-created media and audio tasks that are real product actions", () => {
    for (const type of [
      "asset_image_generation",
      "derived_asset_generation",
      "storyboard_image_generation",
      "video_generation",
      "voice_binding",
      "tts_generation",
    ] as const) {
      expect(assertTaskCreatable({ type, entrypoint: "agent_tool" })).toMatchObject({
        ok: true,
        capability: { type, agentCreatable: true },
      });
    }
  });

  it("closes every task type whose object has no creation path in this build", () => {
    // image_flow_generation 有能跑的 worker，但没有任何地方插入 `image_flows` 行，
    // 任务排进去只会以「not found」失败。Phase-1.2 的九个场景阶段则根本没有 worker，
    // 行会永远卡在 `pending`。
    for (const type of ["image_flow_generation", ...SCENARIO_TASK_TYPES_WITHOUT_WORKER] as const) {
      const capability = taskCapability(type);
      expect(capability.availability).toBe("disabled");
      expect(capability.agentCreatable).toBe(false);
      expect(capability.creatableEntrypoints).toEqual([]);
      expect(assertTaskCreatable({ type, entrypoint: "agent_tool" })).toMatchObject({
        ok: false,
        error: { code: "disabled_task_type", type },
      });
    }
  });

  it("allows chapter writing through its guarded page, agent, and worker-chain entrypoints", () => {
    for (const entrypoint of ["page_route", "agent_tool", "worker_internal"] as const) {
      expect(assertTaskCreatable({ type: "chapter_writing", entrypoint })).toMatchObject({
        ok: true,
        capability: { type: "chapter_writing" },
      });
    }
  });

  it("routes prompt_generation through the standard prompt service instead of the agent task tool", () => {
    expect(taskCapability("prompt_generation")).toMatchObject({
      availability: "internal",
      creatableEntrypoints: ["standard_prompt_service"],
      replacement: "generate_object_prompt",
    });
    expect(assertTaskCreatable({ type: "prompt_generation", entrypoint: "agent_tool" })).toEqual({
      ok: false,
      error: {
        code: "wrong_entrypoint",
        type: "prompt_generation",
        expected: ["standard_prompt_service"],
      },
    });
  });

  it("keeps video_prompt_generation as worker-only legacy drain and disables export creation", () => {
    expect(taskAvailability("video_prompt_generation")).toBe("legacy");
    expect(
      assertTaskCreatable({ type: "video_prompt_generation", entrypoint: "agent_tool" }),
    ).toEqual({
      ok: false,
      error: {
        code: "legacy_task_type",
        type: "video_prompt_generation",
        replacement: "generate_object_prompt",
      },
    });
  });

  it("opens delivery_assembly and export to page routes only, never to agents (D-505, D-513, U-6)", () => {
    for (const type of ["delivery_assembly", "export"] as const) {
      const capability = taskCapability(type);
      expect(capability.availability).toBe("public");
      expect(capability.creatableEntrypoints).toEqual(["page_route"]);
      expect(capability.agentCreatable).toBe(false);
      expect(capability.modelKind).toBeNull();
      expect(capability.stage).toBe("delivery");
      expect(assertTaskCreatable({ type, entrypoint: "page_route" }).ok).toBe(true);
      expect(assertTaskCreatable({ type, entrypoint: "agent_tool" }).ok).toBe(false);
    }
  });

  it("keeps native_av_generation closed until the graph scheduler wiring lands (E04)", () => {
    const capability = taskCapability("native_av_generation");
    expect(capability.availability).toBe("disabled");
    expect(capability.creatableEntrypoints).toEqual([]);
    expect(capability.agentCreatable).toBe(false);
    expect(capability.noWorker).toBe(true);
    for (const entrypoint of ["page_route", "agent_tool", "worker_internal"] as const) {
      expect(assertTaskCreatable({ type: "native_av_generation", entrypoint })).toMatchObject({
        ok: false,
        error: { code: "disabled_task_type" },
      });
    }
  });
});

describe("host recovery marker", () => {
  it.each(["restart", "lease_expired", "reconciled_absent"] as const)(
    "reads reason %s",
    (reason) => {
      expect(readHostRecoveryMarker({ hostRecovery: { count: 2, reason, at: 5 } })).toEqual({
        count: 2,
        reason,
        at: 5,
      });
    },
  );

  it("rejects unknown reasons, bad counts and missing markers", () => {
    expect(
      readHostRecoveryMarker({ hostRecovery: { count: 1, reason: "other", at: 1 } }),
    ).toBeNull();
    expect(
      readHostRecoveryMarker({ hostRecovery: { count: 0, reason: "restart", at: 1 } }),
    ).toBeNull();
    expect(readHostRecoveryMarker({})).toBeNull();
    expect(readHostRecoveryMarker(null)).toBeNull();
  });

  it("能力升级三期的八个新任务类型：阶段、入口、可用性逐项声明", () => {
    expect(taskCapability("image_refinement")).toMatchObject({
      modelKind: "image",
      stage: "asset",
      availability: "public",
      creatableEntrypoints: ["page_route"],
      agentCreatable: false,
      legacyDrain: false,
    });
    expect(taskCapability("image_grid_split")).toMatchObject({
      modelKind: null,
      stage: "asset",
      availability: "public",
      creatableEntrypoints: ["page_route"],
      agentCreatable: false,
    });
    expect(taskCapability("reference_breakdown")).toMatchObject({
      modelKind: "text",
      stage: "storyboard",
      availability: "public",
      creatableEntrypoints: ["page_route"],
      agentCreatable: false,
    });
    expect(taskCapability("speech_transcription")).toMatchObject({
      modelKind: "transcription",
      stage: "project",
      availability: "public",
      creatableEntrypoints: ["page_route", "worker_internal"],
      agentCreatable: false,
    });
    expect(taskCapability("project_archive_import")).toMatchObject({
      modelKind: null,
      stage: "project",
      availability: "public",
      creatableEntrypoints: ["page_route"],
      agentCreatable: false,
    });
    expect(taskCapability("media_compat_preview")).toMatchObject({
      modelKind: null,
      stage: "production",
      availability: "public",
      creatableEntrypoints: ["page_route"],
      agentCreatable: false,
    });
    expect(taskCapability("provider_trial")).toMatchObject({
      modelKind: null,
      stage: "project",
      availability: "public",
      creatableEntrypoints: ["page_route"],
      agentCreatable: false,
    });
    expect(taskCapability("audio_candidate_edit")).toMatchObject({
      modelKind: null,
      stage: "audio",
      availability: "public",
      creatableEntrypoints: ["page_route"],
      agentCreatable: false,
    });
  });

  it("新任务类型 Agent 不可创建：agent_tool 入口被拒", () => {
    for (const type of [
      "image_refinement",
      "image_grid_split",
      "reference_breakdown",
      "speech_transcription",
      "project_archive_import",
      "media_compat_preview",
      "provider_trial",
      "audio_candidate_edit",
    ] as const) {
      expect(assertTaskCreatable({ type, entrypoint: "agent_tool" })).toMatchObject({
        ok: false,
        error: { code: "wrong_entrypoint", type },
      });
      expect(assertTaskCreatable({ type, entrypoint: "page_route" }).ok).toBe(true);
    }
  });

  it("重启可续跑集合：精修、宫格、拉片、配音剪辑加入；识别、归档导入、试生成明确不加", () => {
    expect([...HOST_RESUMABLE_TASK_TYPES].sort()).toEqual(
      [
        "video_generation",
        "image_refinement",
        "image_grid_split",
        "reference_breakdown",
        "audio_candidate_edit",
      ].sort(),
    );
    for (const type of ["speech_transcription", "project_archive_import", "provider_trial"]) {
      expect(isHostResumableTaskType(type), type).toBe(false);
    }
  });
});
