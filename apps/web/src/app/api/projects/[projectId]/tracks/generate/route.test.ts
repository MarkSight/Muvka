import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  created: [] as Record<string, unknown>[],
  clamped: [] as unknown[],
  adjustments: [] as unknown[],
  synced: [] as string[],
  order: [] as string[],
  references: {} as Record<string, { role: string }[]>,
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
  requireProject: async () => ({ id: "project", userId: "user" }),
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
      transport: "comfyui",
      models: [{ kind: "video", modelName: "video-model", durations: [5, 8, 15] }],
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
});
