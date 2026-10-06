import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  created: [] as Record<string, unknown>[],
  clamped: [] as unknown[],
  adjustments: [] as unknown[],
  synced: [] as string[],
  order: [] as string[],
  rows: [
    { id: "trk_1", order: 0, model: null, scriptEpisodeId: null, legacyScriptEpisodeId: null },
  ],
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
  resolveJobProvider: () => ({
    def: {
      transport: "comfyui",
      models: [{ kind: "video", modelName: "video-model", durations: [5, 8, 15] }],
    },
    modelName: "video-model",
  }),
}));
vi.mock("@/lib/server/trackReferenceSync", () => ({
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
  });

  it("准入前先按分镜当前状态重算每条轨的参考", async () => {
    await call({ trackIds: ["trk_1"] });
    expect(state.synced).toEqual(["trk_1"]);
    expect(state.order).toEqual(["sync", "admit"]);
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
});
