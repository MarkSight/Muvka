/**
 * 图片参考容量准入的两条判据 owner 测试（docs/designs/2026-10-12-图片参考容量准入.md D-001 / D-003）。
 *
 * 守护的契约：
 *   1. 声明容量只从 `inputContractFromModel` 的 `identity_ref` 槽位派生（`text` → 0、
 *      `single_image` → 1、`multi_reference` → 8），不在调用点重写一套 8/1/0；
 *   2. `imageModelReferenceLimit` 走派发同一条解析链：ref 必须真的落到同名模型上才算数，
 *      连接未启用、ref 未知或落到别的模型（连接类问题）一律返回 null，让入口原样放行——
 *      不替用户换模型，也不把「连接问题」说成「参考能力问题」。
 *
 * fixture 说明：内存库 + 真实迁移；个人连接用 `buildPersonalProviderDefinition` 造定义行
 * （设置表单产出的图片模型因此只有 `modes: ["text"]`），需要别的模式时直接改存进去的定义 JSON。
 */
import { join } from "node:path";
import {
  type MuvkaDb,
  createDb,
  personalProviderDefinitions,
  projects,
  providerConfigs,
  runMigrations,
  users,
} from "@muvka/db";
import {
  ImageModelDefSchema,
  type PersonalProviderDefinitionInput,
  PersonalProviderDefinitionInputSchema,
  buildPersonalProviderDefinition,
} from "@muvka/shared";
import { describe, expect, it } from "vitest";
import { declaredImageReferenceLimit, imageModelReferenceLimit } from "./workers";

const DRIZZLE_DIR = join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle");

const OWNER = "usr_owner";
const PROJECT = "prj_capacity";

function imageModel(modes: readonly ("text" | "single_image" | "multi_reference")[]) {
  return ImageModelDefSchema.parse({
    kind: "image",
    name: "x",
    modelName: "x",
    modes: [...modes],
    aspectRatios: ["1:1"],
  });
}

/** 个人连接的图片模型定义行；`modes` 缺省就是设置表单产出的 `["text"]`。 */
function definePersonalImageModel(
  db: MuvkaDb,
  id: string,
  modelName: string,
  modes?: readonly ("text" | "single_image" | "multi_reference")[],
) {
  const input: PersonalProviderDefinitionInput = PersonalProviderDefinitionInputSchema.parse({
    name: "火山agent",
    capabilities: ["image"],
    transport: "openai_image",
    models: [{ kind: "image", modelName }],
  });
  const definition = buildPersonalProviderDefinition(input, id);
  if (modes) {
    definition.models = definition.models.map((model) =>
      model.kind === "image" ? { ...model, modes: [...modes] } : model,
    );
  }
  db.insert(personalProviderDefinitions)
    .values({
      id,
      userId: OWNER,
      definition: definition as unknown as Record<string, unknown>,
      capabilities: input.capabilities,
      revision: 1,
      requestId: `req-${id}`,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

function connect(db: MuvkaDb, providerId: string, enabled = true) {
  db.insert(providerConfigs)
    .values({
      id: `pcf_${providerId}`,
      providerId,
      userId: OWNER,
      enabled,
      inputValues: { apiKey: "k", baseUrl: "https://ark.example.test/api/v3" },
      enabledModels: [],
    })
    .run();
}

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, DRIZZLE_DIR);
  db.insert(users)
    .values({ id: OWNER, name: "owner", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: PROJECT, userId: OWNER, name: "Capacity", createdAt: 1, updatedAt: 1 })
    .run();
  return db;
}

describe("declaredImageReferenceLimit", () => {
  it("按定义声明的模式给参考位：只有 text → 0，single_image → 1，multi_reference → 8", () => {
    expect(declaredImageReferenceLimit(imageModel(["text"]))).toBe(0);
    expect(declaredImageReferenceLimit(imageModel(["text", "single_image"]))).toBe(1);
    expect(declaredImageReferenceLimit(imageModel(["text", "multi_reference"]))).toBe(8);
  });
});

describe("imageModelReferenceLimit", () => {
  it("个人连接里只有 text 模式的图片模型声明 0 个参考位", () => {
    const db = makeDb();
    definePersonalImageModel(db, "personal_fire", "doubao-seedream-5.0-pro");
    connect(db, "personal_fire");
    expect(imageModelReferenceLimit(db, PROJECT, "personal_fire::doubao-seedream-5.0-pro")).toBe(0);
  });

  it("声明了 multi_reference 的个人模型给 8 个参考位", () => {
    const db = makeDb();
    definePersonalImageModel(db, "personal_fire", "doubao-seedream-5.0-pro", ["multi_reference"]);
    connect(db, "personal_fire");
    expect(imageModelReferenceLimit(db, PROJECT, "personal_fire::doubao-seedream-5.0-pro")).toBe(8);
  });

  it("个人连接显式引用含冒号的模型名时按该连接的完整声明查找", () => {
    const db = makeDb();
    const modelName = "comfyui-studio-image-t2i:custom";
    definePersonalImageModel(db, "personal_fire", modelName, ["multi_reference"]);
    connect(db, "personal_fire");
    connect(db, "comfyui");
    expect(imageModelReferenceLimit(db, PROJECT, `personal_fire::${modelName}`)).toBe(8);
  });

  it("内置 Seedream 的声明容量是 8", () => {
    const db = makeDb();
    connect(db, "doubao-seedream");
    expect(
      imageModelReferenceLimit(db, PROJECT, "doubao-seedream::doubao-seedream-5-0-pro-260628"),
    ).toBe(8);
  });

  it("连接未启用时不判（返回 null，交给连接类失败面）", () => {
    const db = makeDb();
    definePersonalImageModel(db, "personal_fire", "doubao-seedream-5.0-pro");
    connect(db, "personal_fire", false);
    expect(
      imageModelReferenceLimit(db, PROJECT, "personal_fire::doubao-seedream-5.0-pro"),
    ).toBeNull();
  });

  it("ref 落到别的模型（stale pin）或完全没有可用连接时返回 null", () => {
    const db = makeDb();
    connect(db, "doubao-seedream");
    expect(imageModelReferenceLimit(db, PROJECT, "personal_ghost::no-such-model")).toBeNull();
    expect(imageModelReferenceLimit(db, PROJECT, "doubao-seedream::no-such-model")).toBeNull();
    expect(imageModelReferenceLimit(db, PROJECT, "comfyui-image")).toBeNull();
  });

  it("查不到定义时返回 null，不抛", () => {
    const db = makeDb();
    expect(imageModelReferenceLimit(db, PROJECT, "")).toBeNull();
    expect(imageModelReferenceLimit(db, PROJECT, "unknown::model")).toBeNull();
  });
});
