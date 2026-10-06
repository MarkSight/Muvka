import { COMFYUI_LOCAL_WORKFLOW_IDS } from "@markartland/providers";
import { beforeEach, describe, expect, it, vi } from "vitest";

const T2I = `comfyui::comfyui-studio-image-t2i:${COMFYUI_LOCAL_WORKFLOW_IDS.studioImageT2i}`;
const REF1 = `comfyui::comfyui-studio-image-ref1:${COMFYUI_LOCAL_WORKFLOW_IDS.studioImageRef1}`;
const REF2 = `comfyui::comfyui-studio-image-ref2:${COMFYUI_LOCAL_WORKFLOW_IDS.studioImageRef2}`;

const state = vi.hoisted(() => ({
  refCounts: {} as Record<string, number>,
  created: [] as Record<string, unknown>[],
}));

vi.mock("@/lib/server/context", () => ({
  serverContext: () => ({
    db: {
      select: () => ({
        from: () => ({
          where: () => ({
            all: () =>
              Object.keys(state.refCounts).map((id) => ({
                id,
                sceneNo: 1,
                order: 0,
                scriptEpisodeId: null,
              })),
          }),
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
vi.mock("@/lib/server/defaultModels", () => ({ defaultModelRefForKind: () => T2I }));
vi.mock("@/lib/server/taskCreationPolicy", () => ({ assertTaskEntrypoint: vi.fn() }));
vi.mock("@/lib/server/continuityGenerationConsumers", () => ({
  admitGenerationConsumer: () => ({ ok: true, value: { decision: "ready" } }),
}));
vi.mock("@/lib/server/dataObjects/generationStateTransitions", () => ({
  transitionStoryboardGeneration: vi.fn(),
}));
vi.mock("@/lib/server/promptInjectionPolicy", () => ({
  compileImageGenerationRequest: (_db: unknown, input: { targetId: string }) => ({
    intent: {
      material: Array.from({ length: state.refCounts[input.targetId] ?? 0 }, (_, i) => ({
        role: "identity_ref",
        value: `images/${i}.png`,
      })),
    },
  }),
}));

import { POST } from "./route";

function call(body: Record<string, unknown>) {
  return POST(
    new Request("http://localhost/api/projects/project/storyboards/generate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ projectId: "project" }) },
  );
}

describe("POST storyboards/generate 参考档位路由", () => {
  beforeEach(() => {
    state.refCounts = {};
    state.created = [];
  });

  it("按每个镜头的引用数分组到不同模型", async () => {
    state.refCounts = { a: 0, b: 1, c: 2 };
    const res = await call({ storyboardIds: ["a", "b", "c"] });
    expect(res.status).toBe(200);
    expect(state.created.map((t) => t.model)).toEqual([T2I, REF1, REF2]);
  });

  it("3 个引用整批拒绝且不建任务", async () => {
    state.refCounts = { a: 0, b: 3 };
    const res = await call({ storyboardIds: ["a", "b"] });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("too_many_references");
    expect(body.failures[0]).toMatchObject({ storyboardId: "b", code: "too_many_references" });
    expect(state.created).toHaveLength(0);
  });

  it("显式模型与引用数不匹配时返回所需张数", async () => {
    state.refCounts = { a: 2 };
    const res = await call({ storyboardIds: ["a"], model: REF1 });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("reference_count_mismatch");
    expect(body.failures[0].message).toBe("当前模型需要 1 张参考图，该镜头有 2 张");
    expect(state.created).toHaveLength(0);
  });
});
