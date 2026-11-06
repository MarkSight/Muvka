import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 模型专属参数的服务端贯通（T-E07-F02-099，设计 D-1204 / D-1205 / D-1208）。
 *
 * 链路：声明 → 目录投影 → 预检 → 提交（再校验并冻结）→ `wireSummary` → mock 端点请求体出现线上键。
 * 真实 SQLite（`:memory:`）+ 真实路由与命令；首页注册表里没有内置模型带已核实参数（设计 R-3），
 * 所以给本地 ComfyUI 图片 profile 注入一个带专属参数的模型定义，其余定义保持真实。
 * 派发透传在 `workers.ts`（T-E07-F02-102），这里把冻结值交给真实的图片传输打到 mock fetch，
 * 证明冻结形态可直接写入请求体。
 */

const mocks = vi.hoisted(() => ({
  currentUserId: vi.fn(),
  /** 注入的规格；设为 null 模拟「规格已从定义里删除」。 */
  specs: null as unknown[] | null,
  modelName: "",
}));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));
vi.mock("@/lib/server/guard", () => ({
  requireProject: async () => ({ id: "prj_1", userId: "usr_1" }),
}));

const {
  createDb,
  runMigrations,
  users,
  comfyApiFiles,
  generationAttempts,
  providerConfigs,
  tasks,
} = await import("@muvka/db");
const { COMFYUI_STUDIO_IMAGE_T2I_GENERATION_PROFILE, COMFYUI_LOCAL_WORKFLOW_IDS, runOpenAiImage } =
  await import("@muvka/providers");
const { TaskCenter } = await import("@muvka/tasks");
const db = createDb(":memory:");
const taskCenter = new TaskCenter(db);
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db, taskCenter }) }));
mocks.modelName = COMFYUI_STUDIO_IMAGE_T2I_GENERATION_PROFILE.modelName;

vi.mock("@/lib/server/providerDefinitions", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/server/providerDefinitions")>();
  return {
    ...original,
    findVisibleProviderDefinition: (
      ...args: Parameters<typeof original.findVisibleProviderDefinition>
    ) => {
      const def = original.findVisibleProviderDefinition(...args);
      if (!def || def.id !== "comfyui" || mocks.specs === null) return def;
      return {
        ...def,
        models: [
          ...def.models,
          {
            kind: "image",
            name: "Param image",
            modelName: mocks.modelName,
            parameters: mocks.specs,
          },
        ],
      };
    },
  };
});

const catalogRoute = await import("@/app/api/generations/catalog/route");
const validateRoute = await import("@/app/api/generations/validate/route");
const submitRoute = await import("@/app/api/generations/route");
const capabilitiesRoute = await import(
  "@/app/api/projects/[projectId]/generation-capabilities/route"
);
const { createCreationThread } = await import("@/lib/server/dataObjects/creationThreadCommands");

runMigrations(db);
db.insert(users)
  .values({ id: "usr_1", name: "creator", passwordHash: "test-only", createdAt: 1 })
  .run();
db.insert(providerConfigs)
  .values({
    id: "pcf_test_comfyui",
    providerId: "comfyui",
    userId: null,
    enabled: true,
    inputValues: { baseUrl: "http://127.0.0.1:8188" },
  })
  .run();
db.insert(comfyApiFiles)
  .values({
    id: COMFYUI_LOCAL_WORKFLOW_IDS.studioImageT2i,
    name: "flow-image",
    kind: "image",
    json: JSON.stringify({ "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } } }),
    status: "ready",
    createdAt: 1,
  })
  .run();

const GUIDANCE_SPEC = {
  key: "guidance",
  wireKey: "guidance_scale",
  labelKey: "generation.modelParams.guidance",
  type: "number",
  min: 1,
  max: 10,
  step: 0.5,
  default: 7,
  evidence: { kind: "deployment", ref: "docs/evidence/guidance.md" },
};
const UNVERIFIED_SPEC = {
  key: "hidden",
  wireKey: "hidden_wire",
  labelKey: "generation.modelParams.hidden",
  type: "boolean",
  default: false,
  evidence: null,
};

const PROFILE = COMFYUI_STUDIO_IMAGE_T2I_GENERATION_PROFILE;
// 取自 profile 自己声明的合法组合，避免夹具和注册表漂移。
const TEXT_MODE = PROFILE.modes[0];
const ASPECT = TEXT_MODE?.aspect.values[0] ?? "1:1";
const RESOLUTION = TEXT_MODE?.resolutionDurations[0]?.resolution ?? "1K";

function recipe(modelParameters?: Record<string, string | number | boolean>) {
  return {
    modality: "image",
    mode: "text",
    prompt: { text: "月光下的城堡" },
    inputs: [],
    output: { image: { count: 1, aspect: ASPECT, resolution: RESOLUTION, format: "png" } },
    controls: { promptEnhancement: false },
    selection: { policy: "pinned", providerId: PROFILE.providerId, modelName: PROFILE.modelName },
    ...(modelParameters ? { modelParameters } : {}),
  };
}

function postJson(route: { POST: (req: Request) => Promise<Response> }, body: unknown) {
  return route.POST(
    new Request("http://localhost/api", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

function newThread(): string {
  const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
  if (!thread.ok) throw new Error("thread setup failed");
  return thread.value.id;
}

function frozenParameters(requestId: string): unknown {
  const attempt = db
    .select()
    .from(generationAttempts)
    .where(eq(generationAttempts.requestId, requestId))
    .get();
  return (attempt?.wireSummary as Record<string, unknown> | undefined)?.modelParameters;
}

/** 把冻结值交给真实图片同步传输，返回 mock 端点收到的请求体。 */
async function wireBodyFor(applied: unknown): Promise<Record<string, unknown>> {
  let seen: Record<string, unknown> = {};
  const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
    seen = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({ data: [{ url: "https://example.test/a.png" }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as typeof fetch;
  await runOpenAiImage(
    {
      id: "mock-image",
      version: "1.0",
      name: "Mock",
      description: "",
      transport: "openai_image",
      inputs: [],
      endpoints: {
        baseUrl: "https://mock.test/v1",
        submitPath: "/images/generations",
        pollPath: "",
        authHeader: "Authorization",
        authPrefix: "Bearer ",
      },
      models: [],
      defaultConcurrency: 1,
      defaultRateLimitPerMin: 0,
    } as never,
    { id: "pcf_x", providerId: "mock-image", enabled: true, inputValues: { apiKey: "k" } } as never,
    { model: "m", prompt: "p" },
    { fetchImpl, ...(applied ? { modelParameters: applied as never } : {}) },
  );
  return seen;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.currentUserId.mockResolvedValue("usr_1");
  mocks.specs = [UNVERIFIED_SPEC, GUIDANCE_SPEC];
});

describe("模型专属参数贯通", () => {
  it("目录只投影已核实规格，且剥掉线上键名与证据", async () => {
    const response = await catalogRoute.GET();
    const body = (await response.json()) as {
      models: {
        capability: { modelName: string };
        parameters?: Record<string, { key: string }[]>;
      }[];
    };
    const entry = body.models.find((model) => model.capability.modelName === PROFILE.modelName);
    expect(entry?.parameters?.text).toEqual([
      {
        key: "guidance",
        labelKey: "generation.modelParams.guidance",
        type: "number",
        min: 1,
        max: 10,
        step: 0.5,
        default: 7,
      },
    ]);
    expect(JSON.stringify(entry?.parameters)).not.toContain("guidance_scale");
    expect(JSON.stringify(entry?.parameters)).not.toContain("hidden");
  });

  it("声明被删除后目录不再给出规格，其余模型的投影为空数组", async () => {
    mocks.specs = null;
    const body = (await (await catalogRoute.GET()).json()) as {
      models: { parameters?: Record<string, unknown[]> }[];
    };
    for (const model of body.models) {
      for (const specs of Object.values(model.parameters ?? {})) expect(specs).toEqual([]);
    }
  });

  it("预检与提交共用一套校验：越界被拒，未核实的键同未声明", async () => {
    const invalid = await postJson(validateRoute, {
      scope: { kind: "private" },
      recipe: recipe({ guidance: 99 }),
    });
    const invalidBody = (await invalid.json()) as { valid: boolean; conflicts: { code: string }[] };
    expect(invalidBody.valid).toBe(false);
    expect(invalidBody.conflicts.map((conflict) => conflict.code)).toContain(
      "model_parameter_invalid_value",
    );

    const submitted = await postJson(submitRoute, {
      threadId: newThread(),
      requestId: "req-unverified",
      recipe: recipe({ hidden: true }),
    });
    expect(submitted.status).toBe(422);
    expect(JSON.stringify(await submitted.json())).toContain("model_parameter_unknown");
  });

  it("提交冻结线上键，mock 端点请求体出现 guidance_scale；默认未设置时不出现", async () => {
    const withParams = await postJson(submitRoute, {
      threadId: newThread(),
      requestId: "req-with-params",
      recipe: recipe({ guidance: 7.5 }),
    });
    expect(withParams.status).toBe(200);
    const { requestId } = (await withParams.json()) as { requestId: string };
    const frozen = frozenParameters(requestId);
    expect(frozen).toEqual([{ key: "guidance", wireKey: "guidance_scale", value: 7.5 }]);
    expect(await wireBodyFor(frozen)).toMatchObject({ guidance_scale: 7.5 });

    const without = await postJson(submitRoute, {
      threadId: newThread(),
      requestId: "req-without-params",
      recipe: recipe(),
    });
    expect(without.status).toBe(200);
    const plain = (await without.json()) as { requestId: string };
    expect(frozenParameters(plain.requestId)).toBeUndefined();
    expect(await wireBodyFor(frozenParameters(plain.requestId))).not.toHaveProperty(
      "guidance_scale",
    );
  });

  it("规格删除后再次提交被拒，已冻结的在途 attempt 沿用冻结值", async () => {
    const first = await postJson(submitRoute, {
      threadId: newThread(),
      requestId: "req-before-removal",
      recipe: recipe({ guidance: 3 }),
    });
    const { requestId } = (await first.json()) as { requestId: string };
    mocks.specs = null;
    const tasksBefore = db.select().from(tasks).all().length;

    const retried = await postJson(submitRoute, {
      threadId: newThread(),
      requestId: "req-after-removal",
      recipe: recipe({ guidance: 3 }),
    });
    expect(retried.status).toBe(422);
    expect(JSON.stringify(await retried.json())).toContain("model_parameter_unknown");
    expect(frozenParameters(requestId)).toEqual([
      { key: "guidance", wireKey: "guidance_scale", value: 3 },
    ]);
    expect(db.select().from(tasks).all()).toHaveLength(tasksBefore);
  });

  it("能力接口对视频目标给出模式无关的可见规格与 nativeAudio，且不含线上键", async () => {
    const response = await capabilitiesRoute.GET(
      new Request(
        "http://localhost/api/projects/prj_1/generation-capabilities?kind=video_track&id=trk_1&modelRef=vidu::viduq3-pro",
      ),
      { params: Promise.resolve({ projectId: "prj_1" }) },
    );
    const body = (await response.json()) as {
      modelParameters: { key: string; type: string }[];
      nativeAudio: boolean;
    };
    expect(body.nativeAudio).toBe(true);
    expect(body.modelParameters.map((spec) => spec.key)).toEqual(["audioKind"]);
    expect(JSON.stringify(body.modelParameters)).not.toContain("audio_type");
  });

  it("能力接口对图片目标不下发模型参数", async () => {
    const response = await capabilitiesRoute.GET(
      new Request(
        "http://localhost/api/projects/prj_1/generation-capabilities?kind=asset&id=a1&modelRef=comfyui::comfyui-image",
      ),
      { params: Promise.resolve({ projectId: "prj_1" }) },
    );
    const body = (await response.json()) as { modelParameters: unknown[]; nativeAudio: boolean };
    expect(body.modelParameters).toEqual([]);
    expect(body.nativeAudio).toBe(false);
  });
});
