import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

/**
 * `createGenerationRequest` 的模型参数再校验与冻结（T-E07-F02-099，设计 D-1204 / D-1205）。
 *
 * 真实 SQLite（`:memory:`）+ 真实命令；规格由调用方注入的解析函数提供，所以不依赖任何内置定义。
 * 钉住的是本地图片 profile——它没有内置参数声明，注入的规格正好模拟「已核实的专属参数」。
 */

const { createDb, runMigrations, users, comfyApiFiles, generationAttempts } = await import(
  "@muvka/db"
);
const { COMFYUI_IMAGE_GENERATION_PROFILE, COMFYUI_LOCAL_WORKFLOW_IDS } = await import(
  "@muvka/providers"
);
const { createCreationThread } = await import("./creationThreadCommands");
const { createGenerationRequest } = await import("./generationRequestCommands");

const db = createDb(":memory:");
runMigrations(db);
db.insert(users)
  .values({ id: "usr_1", name: "creator", passwordHash: "test-only", createdAt: 1 })
  .run();
db.insert(comfyApiFiles)
  .values({
    id: COMFYUI_LOCAL_WORKFLOW_IDS.image,
    name: "flow-image",
    kind: "image",
    json: JSON.stringify({ "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } } }),
    status: "ready",
    createdAt: 1,
  })
  .run();

const PROFILE = COMFYUI_IMAGE_GENERATION_PROFILE;

/** 两条已核实规格：整数区间与枚举；故意把 key 顺序写成 b 在前，验证冻结按 key 排序。 */
const SPECS = [
  {
    key: "zeta",
    wireKey: "zeta_wire",
    labelKey: "generation.modelParams.zeta",
    type: "integer",
    min: 1,
    max: 10,
    step: 1,
    default: 5,
    evidence: { kind: "deployment", ref: "docs/evidence/zeta.md" },
  },
  {
    key: "alpha",
    wireKey: "alpha_wire",
    labelKey: "generation.modelParams.alpha",
    type: "enum",
    options: [
      { value: "a", labelKey: "generation.modelParams.alpha.a" },
      { value: "b", labelKey: "generation.modelParams.alpha.b" },
    ],
    default: "a",
    evidence: { kind: "deployment", ref: "docs/evidence/alpha.md" },
  },
] as const;

function recipe(modelParameters?: Record<string, string | number | boolean>) {
  return {
    modality: "image" as const,
    mode: "text" as const,
    prompt: { text: "月光下的城堡" },
    inputs: [],
    output: { image: { count: 1, aspect: "16:9", resolution: "1.5K", format: "png" as const } },
    controls: { promptEnhancement: false },
    selection: {
      policy: "pinned" as const,
      providerId: PROFILE.providerId,
      modelName: PROFILE.modelName,
    },
    ...(modelParameters ? { modelParameters } : {}),
  };
}

let counter = 0;
function submit(
  recipeInput: unknown,
  resolver?: (providerId: string, modelName: string) => unknown,
) {
  const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
  if (!thread.ok) throw new Error("thread setup failed");
  counter += 1;
  return createGenerationRequest(db, {
    userId: "usr_1",
    threadId: thread.value.id,
    clientRequestId: `req-${counter}`,
    recipe: recipeInput,
    capabilityProfiles: [PROFILE],
    availability: [{ providerId: PROFILE.providerId, state: "connected" }],
    ...(resolver ? { modelParameterSpecs: resolver as never } : {}),
  });
}

function wireSummaryOf(requestId: string): Record<string, unknown> {
  const attempt = db
    .select()
    .from(generationAttempts)
    .where(eq(generationAttempts.requestId, requestId))
    .get();
  return (attempt?.wireSummary ?? {}) as Record<string, unknown>;
}

describe("createGenerationRequest 模型参数", () => {
  it("提交再校验冲突返回 capability_conflict 且不写任何行", () => {
    const outcome = submit(recipe({ zeta: 99 }), () => SPECS);
    expect(outcome.ok).toBe(false);
    if (outcome.ok || outcome.kind !== "capability_conflict") throw new Error("wrong branch");
    expect(outcome.conflicts.conflicts[0]?.conflicts).toEqual([
      {
        code: "model_parameter_invalid_value",
        path: ["modelParameters", "zeta"],
        messageKey: "generation.capability.model_parameter_invalid_value",
        actual: 99,
        allowed: [1, 10],
      },
    ]);
    const count = db.$client.prepare("SELECT COUNT(*) AS c FROM generation_requests").get() as {
      c: number;
    };
    expect(count.c).toBe(0);
  });

  it("解析函数返回 null 时全部键按 model_parameter_unknown 拒绝", () => {
    const outcome = submit(recipe({ zeta: 3 }), () => null);
    if (outcome.ok || outcome.kind !== "capability_conflict") throw new Error("wrong branch");
    expect(outcome.conflicts.conflicts[0]?.conflicts[0]?.code).toBe("model_parameter_unknown");
  });

  it("成功时 wireSummary 冻结按 key 排序的 applied 列表", () => {
    const outcome = submit(recipe({ zeta: 3, alpha: "b" }), () => SPECS);
    if (!outcome.ok) throw new Error("submit failed");
    expect(wireSummaryOf(outcome.requestId).modelParameters).toEqual([
      { key: "alpha", wireKey: "alpha_wire", value: "b" },
      { key: "zeta", wireKey: "zeta_wire", value: 3 },
    ]);
  });

  it("没有参数时 wireSummary 不写 modelParameters 键", () => {
    const outcome = submit(recipe(), () => SPECS);
    if (!outcome.ok) throw new Error("submit failed");
    expect("modelParameters" in wireSummaryOf(outcome.requestId)).toBe(false);
  });

  it("空对象被规范化删除，同样不写键", () => {
    const outcome = submit(recipe({}), () => SPECS);
    if (!outcome.ok) throw new Error("submit failed");
    expect("modelParameters" in wireSummaryOf(outcome.requestId)).toBe(false);
  });
});
