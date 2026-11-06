import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  created: [] as Record<string, unknown>[],
  clamped: [] as unknown[],
  adjustments: [] as unknown[],
  synced: [] as string[],
  order: [] as string[],
  references: {} as Record<string, { role: string }[]>,
  /** 为 false 时 requireProject 返回 null，模拟他人的项目。 */
  projectVisible: true,
  /** 注入的模型参数规格；null 表示模型不可见。 */
  specs: null as unknown[] | null,
  specResolutions: [] as string[][],
  rows: [
    { id: "trk_1", order: 0, model: null, scriptEpisodeId: null, legacyScriptEpisodeId: null },
  ] as Array<{
    id: string;
    order: number;
    model: string | null;
    scriptEpisodeId: string | null;
    legacyScriptEpisodeId: string | null;
  }>,
}));

vi.mock("@/lib/server/context", () => ({
  serverContext: () => ({
    db: {
      select: () => ({
        from: () => ({
          leftJoin: () => ({ where: () => ({ all: () => state.rows }) }),
        }),
      }),
    },
    taskCenter: {
      createOrReuseActive: (input: Record<string, unknown>) => {
        state.created.push(input);
        return { task: { id: `task-${state.created.length}` }, reused: false };
      },
    },
  }),
}));
vi.mock("@/lib/server/mediaCandidates", () => ({
  approveTrackKeyframesForGeneration: () => {
    state.order.push("approve");
    return { ok: true };
  },
}));
vi.mock("@/lib/server/guard", () => ({
  requireProject: async () => (state.projectVisible ? { id: "project", userId: "user" } : null),
}));
vi.mock("@/lib/server/modelParameterSpecs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/modelParameterSpecs")>()),
  resolveModelParameterSpecsForProject: (
    _db: unknown,
    _projectId: string,
    providerId: string,
    modelName: string,
  ) => {
    state.specResolutions.push([providerId, modelName]);
    return state.specs;
  },
}));
vi.mock("@/lib/server/defaultModels", () => ({ defaultModelRefForKind: () => "p::video-model" }));
vi.mock("@/lib/server/projectMediaSync", () => ({ ensureProjectProductionMediaVersions: vi.fn() }));
vi.mock("@/lib/server/continuityGenerationConsumers", () => ({
  admitGenerationConsumer: () => {
    state.order.push("admit");
    return { ok: true, value: { decision: "ready" } };
  },
}));
vi.mock("@/lib/server/dataObjects/generationStateTransitions", () => ({
  transitionTrackGeneration: vi.fn(),
}));
vi.mock("@/lib/server/taskCreationPolicy", () => ({
  assertTaskEntrypoint: vi.fn(),
  resolveProjectTaskBinding: () => ({}),
}));
vi.mock("@/lib/server/workers", () => ({
  resolveComfyWorkflow: () => ({ id: "cwf_85a4295c9b6302f1", json: "{}" }),
  resolveJobProvider: () => ({
    def: {
      id: "p",
      transport: "comfyui",
      models: [
        {
          kind: "video",
          modelName: "video-model",
          durations: [5, 8, 15],
          supportsAudio: true,
        },
      ],
    },
    modelName: "video-model",
  }),
}));
vi.mock("@/lib/server/trackReferenceSync", () => ({
  computeTrackReferences: (_db: unknown, _projectId: string, trackId: string) =>
    state.references[trackId] ?? [],
  syncTrackReferences: (_db: unknown, _projectId: string, trackId: string) => {
    state.synced.push(trackId);
    state.order.push("sync");
    return { changed: true };
  },
}));
vi.mock("@/lib/server/dataObjects/trackCommands", () => ({
  clampTracksDurationToModel: (_db: unknown, _ctx: unknown, entries: unknown[]) => {
    state.clamped.push(entries);
    return state.adjustments;
  },
}));

import { POST } from "./route";

function call(body: Record<string, unknown>) {
  return POST(
    new Request("http://localhost/api/projects/project/tracks/generate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ projectId: "project" }) },
  );
}

describe("POST tracks/generate 时长夹取", () => {
  beforeEach(() => {
    state.created = [];
    state.clamped = [];
    state.adjustments = [];
    state.synced = [];
    state.order = [];
    state.references = {};
    state.projectVisible = true;
    state.specs = null;
    state.specResolutions = [];
    state.rows = [
      { id: "trk_1", order: 0, model: null, scriptEpisodeId: null, legacyScriptEpisodeId: null },
    ];
  });

  it("准入前先按分镜当前状态重算每条轨的参考", async () => {
    await call({ trackIds: ["trk_1"] });
    expect(state.synced).toEqual(["trk_1"]);
    expect(state.order).toEqual(["sync", "approve", "admit"]);
  });

  it("提交前按所选模型夹取轨道时长并在响应里返回调整清单", async () => {
    state.adjustments = [{ trackId: "trk_1", fromSec: 4, toSec: 5 }];
    const res = await call({ trackIds: ["trk_1"] });
    expect(res.status).toBe(200);
    expect(state.clamped).toEqual([[{ trackId: "trk_1", minSec: 5, maxSec: 15 }]]);
    const body = await res.json();
    expect(body.durationAdjustments).toEqual([{ trackId: "trk_1", fromSec: 4, toSec: 5 }]);
    expect(state.created).toHaveLength(1);
  });

  it("没有调整时返回空清单", async () => {
    const body = await (await call({ trackIds: ["trk_1"] })).json();
    expect(body.durationAdjustments).toEqual([]);
  });

  it("批量按每条轨当前素材选档，冻结的是具体工作流", async () => {
    state.rows = ["first", "both", "none"].map((id, order) => ({
      id,
      order,
      model: "comfyui::comfyui-minimax-h3-studio-t2v",
      scriptEpisodeId: null,
      legacyScriptEpisodeId: null,
    }));
    state.references = {
      first: [{ role: "first_frame" }],
      both: [{ role: "first_frame" }, { role: "last_frame" }],
      none: [],
    };
    const response = await call({ trackIds: ["first", "both", "none"] });
    expect(response.status).toBe(200);
    expect(state.created.map((task) => task.model)).toEqual([
      "comfyui::comfyui-minimax-h3-studio-i2v:cwf_1581cded21e80cd9",
      "comfyui::comfyui-minimax-h3-studio-fl2v:cwf_9e5a1c497185d1bb",
      "comfyui::comfyui-minimax-h3-studio-t2v:cwf_e50510508dc7e55e",
    ]);
  });

  it("高级选项显式指定时，单条任务保留所选工作流", async () => {
    state.rows[0]!.model = "comfyui::comfyui-minimax-h3-studio-t2v";
    state.references = { trk_1: [{ role: "first_frame" }] };
    await call({ trackIds: ["trk_1"], model: "comfyui::comfyui-video:custom" });
    expect(state.created[0]?.model).toBe("comfyui::comfyui-video:custom");
  });

  it("通用默认工作流不再把已有首帧送到口型图", async () => {
    state.rows[0]!.model = "comfyui::comfyui-video";
    state.references = { trk_1: [{ role: "first_frame" }] };
    await call({ trackIds: ["trk_1"] });
    expect(state.created[0]?.model).toBe(
      "comfyui::comfyui-minimax-h3-studio-i2v:cwf_1581cded21e80cd9",
    );
  });

  describe("模型专属参数", () => {
    const SPEC = {
      key: "audioKind",
      wireKey: "audio_type",
      labelKey: "generation.modelParams.audioKind",
      type: "enum",
      options: [
        { value: "dialogue", labelKey: "generation.modelParams.audioKind.dialogue" },
        { value: "sfx", labelKey: "generation.modelParams.audioKind.sfx" },
      ],
      default: "dialogue",
      evidence: { kind: "deployment", ref: "docs/evidence/audio-kind.md" },
    };

    it("带参数但 model 为 null 返回 400 且不建任务", async () => {
      state.specs = [SPEC];
      const res = await call({ trackIds: ["trk_1"], modelParameters: { audioKind: "sfx" } });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "model_parameters_require_model" });
      expect(state.created).toHaveLength(0);
    });

    it("空对象等同没有参数，model 为 null 照常提交", async () => {
      const res = await call({ trackIds: ["trk_1"], modelParameters: {} });
      expect(res.status).toBe(200);
      expect(state.created[0]?.payload).not.toHaveProperty("modelParameters");
    });

    it("冲突整批不建任务返回 422 并带冲突列表", async () => {
      state.specs = [SPEC];
      state.rows = ["a", "b"].map((id, order) => ({
        id,
        order,
        model: null,
        scriptEpisodeId: null,
        legacyScriptEpisodeId: null,
      }));
      const res = await call({
        trackIds: ["a", "b"],
        model: "p::video-model",
        modelParameters: { audioKind: "music" },
      });
      expect(res.status).toBe(422);
      const body = await res.json();
      expect(body.error).toBe("model_parameter_conflict");
      expect(body.conflicts).toEqual([
        {
          code: "model_parameter_invalid_value",
          path: ["modelParameters", "audioKind"],
          messageKey: "generation.capability.model_parameter_invalid_value",
          actual: "music",
          allowed: ["dialogue", "sfx"],
        },
      ]);
      expect(state.created).toHaveLength(0);
      expect(state.order).toEqual([]);
    });

    it("模型不可见时所有参数键按 model_parameter_unknown 拒绝", async () => {
      state.specs = null;
      const res = await call({
        trackIds: ["trk_1"],
        model: "p::video-model",
        modelParameters: { audioKind: "sfx" },
      });
      expect(res.status).toBe(422);
      expect((await res.json()).conflicts[0].code).toBe("model_parameter_unknown");
    });

    it("通过时任务 payload 含按 key 排序的 applied 列表，并按解析出的 provider 与模型取规格", async () => {
      state.specs = [SPEC];
      const res = await call({
        trackIds: ["trk_1"],
        model: "p::video-model",
        modelParameters: { audioKind: "sfx" },
      });
      expect(res.status).toBe(200);
      expect(state.specResolutions).toEqual([["p", "video-model"]]);
      expect(state.created[0]?.payload).toMatchObject({
        modelParameters: [{ key: "audioKind", wireKey: "audio_type", value: "sfx" }],
      });
    });

    it("他人项目返回 404 且不解析规格", async () => {
      state.projectVisible = false;
      state.specs = [SPEC];
      const res = await call({
        trackIds: ["trk_1"],
        model: "p::video-model",
        modelParameters: { audioKind: "sfx" },
      });
      expect(res.status).toBe(404);
      expect(state.specResolutions).toEqual([]);
      expect(state.created).toHaveLength(0);
    });
  });
});
