import type { CreationModelCatalogResponse } from "@/lib/creationModelCatalog";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";

/**
 * 模型目录契约：真实 SQLite（`:memory:`）+ 真实 route，只打桩登录态。
 *
 * composer 以目录起手，所以它必须守住三件事：列出的组合与提交 API 解析的注册表完全一致；可用性按调用者
 * 自己的连接层级判定；推荐默认值对其 profile 的每一种 mode 都合法。
 * fixture：给 `usr_1` 建了启用的 comfyui 与 hailuo-minimax 连接（本地族 + 云端视频族各一），
 * 于是 `usr_1` 这两族 connected、其余 unavailable，`usr_2` 全为 unavailable，一次覆盖各分支。
 * 本地 profile 钉住了 workflow id（D-004），所以还要把每条钉住的行登记进 `comfy_api_files`
 * （20261005 起，行缺失的 profile 在目录里降为 unavailable——见「钉绑 workflow 行删除」用例）。
 */

const mocks = vi.hoisted(() => ({ currentUserId: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));

// route 必须动态载入：mock 工厂闭包引用了下一行的 `db`，静态 import 会在 `db` 初始化前求值它。
const { createDb, runMigrations, comfyApiFiles, providerConfigs, users } = await import(
  "@markartland/db"
);
const db = createDb(":memory:");
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db }) }));

const { GET } = await import("./route");
const { CREATION_NEW_TASK_PROFILE_REGISTRY } = await import(
  "@/lib/server/creationGenerationRegistry"
);
const { COMFYUI_LOCAL_WORKFLOW_IDS } = await import("@markartland/providers");

runMigrations(db);
db.insert(users)
  .values([
    { id: "usr_1", name: "creator", passwordHash: "test-only", createdAt: 1 },
    { id: "usr_2", name: "other", passwordHash: "test-only", createdAt: 2 },
  ])
  .run();
// 每条本地 profile 钉住的 workflow id 都有对应行（占位 JSON 即可，目录只查存在性）。
// 20261006：legacy 的 configA 文生图不再进目录，但 studio 全系 + configA 视频都在。
db.insert(comfyApiFiles)
  .values(
    (Object.entries(COMFYUI_LOCAL_WORKFLOW_IDS) as [string, string][])
      .map(([key, id]) => [/image/i.test(key) ? "image" : "video", id] as const)
      .map(([kind, id], index) => ({
        id,
        name: `flow-${index}`,
        kind,
        json: JSON.stringify({
          "1": { class_type: "CLIPTextEncode", inputs: { text: "prompt" } },
          "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
        }),
        status: "ready",
        createdAt: index + 1,
      })),
  )
  .run();
db.insert(providerConfigs)
  .values([
    {
      id: "pcf_personal_comfyui",
      providerId: "comfyui",
      userId: "usr_1",
      enabled: true,
      inputValues: { baseUrl: "http://127.0.0.1:8188" },
    },
    // 20261003 反馈: the reporter's exact setup — an enabled MiniMax Video
    // connection must light up its two cloud families instead of an empty
    // video dropdown. (2026-10-12: the provider is displayed as `MiniMax Video`
    // so it no longer reads alike the text connection `MiniMax Text`.)
    {
      id: "pcf_personal_hailuo",
      providerId: "hailuo-minimax",
      userId: "usr_1",
      enabled: true,
      inputValues: { apiKey: "test-only" },
    },
  ])
  .run();

/** 以指定登录态跑一次真实 GET；`null` 表示未登录。 */
async function catalogFor(userId: string | null) {
  mocks.currentUserId.mockResolvedValue(userId);
  const response = await GET();
  return { status: response.status, body: (await response.json()) as CreationModelCatalogResponse };
}

describe("GET /api/generations/catalog", () => {
  it("rejects anonymous callers", async () => {
    expect((await catalogFor(null)).status).toBe(401);
  });

  it("lists exactly the new-task registry, grouped into local model families", async () => {
    const { status, body } = await catalogFor("usr_1");
    expect(status).toBe(200);
    // 逐条比对 profileRef（`<providerId>:<modelName>:<profileVersion>`），目录多一条或少一条都算违约。
    // 20261006：目录只列新任务候选——legacy（configA 文生图）不在其中，提交注册表仍含它供
    // 冻结请求重试解析。
    expect(body.models.map((entry) => entry.capability.profileRef).sort()).toEqual(
      CREATION_NEW_TASK_PROFILE_REGISTRY.map(
        (profile) => `${profile.providerId}:${profile.modelName}:${profile.profileVersion}`,
      ).sort(),
    );
    const families = new Set(body.models.map((entry) => entry.familyId));
    // 20261003 反馈: each declared Seedream model is its own family (the old
    // bundled "Seedream 图像" row hid the five models the API actually offers).
    // 20261003 可灵接入: the four Kling wire ids are likewise one family each.
    // 20261003 海螺接入: the two MiniMax Hailuo cloud models are one family each.
    // 20261006: the legacy configA t2i profile left the catalog — its
    // "comfyui-image-local" row is gone, Qwen-Image studio is the local image family.
    expect(families).toEqual(
      new Set([
        "minimax-h3-local",
        "qwen-image-studio",
        "doubao-seedream-5-0-pro",
        "doubao-seedream-5-0",
        "doubao-seedream-5-0-flash",
        "doubao-seedream-4-5",
        "doubao-seedream-4-0",
        "minimax-h3-cloud",
        "minimax-h3-max-cloud",
        "kling-3-0",
        "kling-3-0-turbo",
        "kling-2-6",
        "kling-2-5-turbo",
      ]),
    );
    // 20260926: the cloud extension (Ark Seedream) rides alongside the
    // local families — same registry, per-family deployment badges.
    // 20261003: Kling and the MiniMax Hailuo cloud models join the cloud tier.
    const isCloudFamily = (familyId: string) =>
      familyId.startsWith("doubao-seedream") ||
      familyId.startsWith("kling") ||
      familyId === "minimax-h3-cloud" ||
      familyId === "minimax-h3-max-cloud";
    expect(
      body.models
        .filter((entry) => isCloudFamily(entry.familyId))
        .every((entry) => entry.deployment === "cloud"),
    ).toBe(true);
    expect(
      body.models
        .filter((entry) => !isCloudFamily(entry.familyId))
        .every((entry) => entry.deployment === "local"),
    ).toBe(true);
    // 20260926: every row carries the family's display name + backing provider,
    // so the composer's model dropdown shows ONE row per family instead of a
    // raw profile id (`comfyui:comfyui-minimax-h3-configa-ref2va:cwf_…`).
    expect(body.models.every((entry) => entry.familyLabel.trim() !== "")).toBe(true);
    expect(
      body.models
        .filter((entry) => !isCloudFamily(entry.familyId))
        .every((entry) => entry.familyProviderName === "ComfyUI"),
    ).toBe(true);
    expect(
      body.models
        .filter((entry) => entry.familyId.startsWith("kling"))
        .every((entry) => entry.familyProviderName === "Kling"),
    ).toBe(true);
    expect(
      body.models
        .filter((entry) => entry.familyId.startsWith("doubao-seedream"))
        .every((entry) => entry.familyProviderName === "Doubao Image (Volcengine Ark)"),
    ).toBe(true);
    expect(
      body.models
        .filter(
          (entry) =>
            entry.familyId === "minimax-h3-cloud" || entry.familyId === "minimax-h3-max-cloud",
        )
        .every((entry) => entry.familyProviderName === "MiniMax Video"),
    ).toBe(true);
    // The two Hailuo cloud families ride the pre-declared catalog labels; the
    // local ComfyUI MiniMax H3 family keeps its own row.
    const hailuoCloud = body.models
      .filter(
        (entry) =>
          entry.familyId === "minimax-h3-cloud" || entry.familyId === "minimax-h3-max-cloud",
      )
      .map((entry) => [entry.familyId, entry.familyLabel, entry.capability.modelName] as const)
      .sort((left, right) => left[0].localeCompare(right[0]));
    expect(hailuoCloud).toEqual([
      ["minimax-h3-cloud", "MiniMax H3（云端）", "MiniMax-H3"],
      ["minimax-h3-max-cloud", "MiniMax H3-Max", "MiniMax-H3-Max"],
    ]);
    expect(
      body.models
        .filter((entry) => entry.familyId === "minimax-h3-local")
        .every((entry) => entry.familyLabel === "MiniMax H3"),
    ).toBe(true);
    // One Seedream model per family, labeled with the builtin's display name —
    // the same five rows the API connection settings list.
    const seedreamLabels = body.models
      .filter((entry) => entry.familyId.startsWith("doubao-seedream"))
      .map((entry) => [entry.familyId, entry.familyLabel, entry.capability.modelName] as const)
      .sort((left, right) => left[0].localeCompare(right[0]));
    expect(seedreamLabels).toEqual([
      ["doubao-seedream-4-0", "Seedream 4.0", "doubao-seedream-4-0-250828"],
      ["doubao-seedream-4-5", "Seedream 4.5", "doubao-seedream-4-5-251128"],
      ["doubao-seedream-5-0", "Seedream 5.0", "doubao-seedream-5-0-260128"],
      ["doubao-seedream-5-0-flash", "Seedream 5.0 Flash", "doubao-seedream-5-0-flash-260915"],
      ["doubao-seedream-5-0-pro", "Seedream 5.0 Pro", "doubao-seedream-5-0-pro-260628"],
    ]);
  });

  it("reports availability for the caller's own connection tier", async () => {
    const own = await catalogFor("usr_1");
    expect(
      own.body.models
        .filter((entry) => entry.capability.providerId === "comfyui")
        .every((entry) => entry.availability === "connected"),
    ).toBe(true);
    // 20261003 反馈: an enabled Hailuo connection lights up exactly its two
    // cloud families — the reporter's video dropdown was empty without this.
    expect(
      own.body.models
        .filter((entry) => entry.capability.providerId === "hailuo-minimax")
        .map((entry) => [entry.familyId, entry.availability] as const),
    ).toEqual([
      ["minimax-h3-cloud", "connected"],
      ["minimax-h3-max-cloud", "connected"],
    ]);
    // The other cloud extension stays unavailable without a matching connection.
    expect(
      own.body.models
        .filter((entry) => entry.capability.providerId === "doubao-seedream")
        .every((entry) => entry.availability === "unavailable"),
    ).toBe(true);
    const other = await catalogFor("usr_2");
    expect(other.body.models.every((entry) => entry.availability === "unavailable")).toBe(true);
  });

  it("recommends defaults that are legal for every mode of the profile", async () => {
    const { body } = await catalogFor("usr_1");
    for (const entry of body.models) {
      for (const mode of entry.capability.modes) {
        const { aspect, resolution, durationSec } = entry.recommended;
        // `free` 画幅对取值不设限，只有 `fixed` 与 `adaptive_or_fixed` 要求推荐值落在枚举内。
        const aspectLegal =
          mode.aspect.kind === "fixed" || mode.aspect.kind === "adaptive_or_fixed"
            ? mode.aspect.values.includes(aspect)
            : true;
        expect(aspectLegal, `${entry.capability.profileRef}/${mode.mode} aspect`).toBe(true);
        const tier = mode.resolutionDurations.find((row) => row.resolution === resolution);
        expect(tier, `${entry.capability.profileRef}/${mode.mode} resolution`).toBeDefined();
        // 只有视频要按时长计费/切档，图片没有 `durationsSec` 这一层。
        if (entry.capability.modality === "video") {
          expect(tier?.durationsSec).toContain(durationSec);
        }
      }
    }
  });

  // 20261005 回归：提交在钉绑 workflow 行缺失时必被 `workflow_missing` 拒掉
  // （`freezeWorkflowBinding`，D-004），所以目录不能把这样的 profile 摆成 connected。
  // 复现的是真实故障链：库里没有 workflow 行、comfyui 连接仍启用 → composer 照常提供
  // 该模型 → 提交失败只剩一句笼统的「提交失败」。
  it("downgrades profiles whose pinned workflow row is gone to unavailable", async () => {
    // 删掉 studio 文生图 workflow 行：只有 qwen-image-studio 族受影响，其余本地族照旧 connected。
    db.delete(comfyApiFiles)
      .where(eq(comfyApiFiles.id, COMFYUI_LOCAL_WORKFLOW_IDS.studioImageT2i))
      .run();

    const { body } = await catalogFor("usr_1");
    // 只删 t2i 的行：族里另一条 ref1 profile 的行还在，照旧 connected——降级按 profile 逐条判定。
    const image = body.models.filter(
      (entry) =>
        entry.familyId === "qwen-image-studio" &&
        entry.capability.modelName ===
          `comfyui-studio-image-t2i:${COMFYUI_LOCAL_WORKFLOW_IDS.studioImageT2i}`,
    );
    expect(image.length).toBeGreaterThan(0);
    expect(image.every((entry) => entry.availability === "unavailable")).toBe(true);
    expect(
      body.models
        .filter((entry) => entry.familyId === "minimax-h3-local")
        .every((entry) => entry.availability === "connected"),
    ).toBe(true);

    // 行恢复后目录立即回到 connected——目录是每次请求现算的，不需要重启或失效。
    db.insert(comfyApiFiles)
      .values({
        id: COMFYUI_LOCAL_WORKFLOW_IDS.studioImageT2i,
        name: "flow-image",
        kind: "image",
        json: JSON.stringify({ "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } } }),
        status: "ready",
        createdAt: 99,
      })
      .run();
    const restored = await catalogFor("usr_1");
    expect(
      restored.body.models
        .filter(
          (entry) =>
            entry.familyId === "qwen-image-studio" &&
            entry.capability.modelName ===
              `comfyui-studio-image-t2i:${COMFYUI_LOCAL_WORKFLOW_IDS.studioImageT2i}`,
        )
        .every((entry) => entry.availability === "connected"),
    ).toBe(true);
  });

  // F-033 复现：新数据目录没有视频 workflow 行时，连接再启用，H3 本地视频族也是 unavailable，
  // 首页 composer（只显示非 unavailable）会读成「暂无模型」。这是有意的过滤（提交必被 workflow_missing 拒掉），
  // 空态说明由 composer 负责；工作流自动登记属于 F-046。
  it("reports the local video family as unavailable when its workflow rows are missing", async () => {
    const videoIds: string[] = Object.entries(COMFYUI_LOCAL_WORKFLOW_IDS)
      .filter(([key]) => !/image/i.test(key))
      .map(([, id]) => id);
    const saved = db
      .select()
      .from(comfyApiFiles)
      .all()
      .filter((row) => videoIds.includes(row.id));
    for (const id of videoIds) db.delete(comfyApiFiles).where(eq(comfyApiFiles.id, id)).run();

    const { body } = await catalogFor("usr_1");
    const video = body.models.filter((entry) => entry.familyId === "minimax-h3-local");
    expect(video.length).toBeGreaterThan(0);
    expect(video.every((entry) => entry.availability === "unavailable")).toBe(true);

    db.insert(comfyApiFiles).values(saved).run();
  });
});
