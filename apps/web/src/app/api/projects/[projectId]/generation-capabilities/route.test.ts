/**
 * 生成能力投影路由（只读）的契约测试：默认模型解析、按候选模型投影、以及「未知 ref 投影成全 false」的降级。
 *
 * 投影要按项目 owner 解析模型定义（设计来源 D-005），空对象 db 桩不再忠实，所以这里起真库并铺一个
 * owner 行。`requireProject` 与 `defaultModelRefForKind` 打桩，只验路由自己的分支与调用顺序。
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { createDb, runMigrations, users } from "@muvka/db";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireProject: vi.fn(),
  defaultModelRefForKind: vi.fn(),
  db: { current: undefined as unknown },
}));

vi.mock("@/lib/server/guard", () => ({ requireProject: mocks.requireProject }));
vi.mock("@/lib/server/context", () => ({
  serverContext: vi.fn(() => ({ db: mocks.db.current })),
}));
vi.mock("@/lib/server/defaultModels", () => ({
  defaultModelRefForKind: mocks.defaultModelRefForKind,
}));

import { GET } from "./route";

/**
 * 从测试文件往上找仓库根（含 `packages/db/drizzle` 的那一层）。
 *
 * 数 `..` 段数太脆：本文件在八层深处，差一层就得到一句没用的「Migrations folder not found」，
 * 而不是真正的断言失败。找不到直接抛，避免用错目录静默建库。
 */
function repoRoot(): string {
  let current = __dirname;
  for (let depth = 0; depth < 15; depth += 1) {
    if (existsSync(join(current, "packages", "db", "drizzle", "meta", "_journal.json"))) {
      return current;
    }
    current = dirname(current);
  }
  throw new Error("repository root not found from test file");
}

/** 建一份跑过迁移的内存库，并铺上项目 owner：能力投影要按 owner 解析模型定义（D-005）。 */
function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(repoRoot(), "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_owner", name: "owner", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  return db;
}

/** 造一个带 query 的 GET 请求；query 由 `URLSearchParams` 编码，中文与特殊字符不必手写转义。 */
function request(projectId: string, query: Record<string, string>) {
  const search = new URLSearchParams(query).toString();
  return new Request(
    `http://localhost/api/projects/${projectId}/generation-capabilities?${search}`,
  );
}

describe("D-021 generation-capabilities 只读投影", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireProject.mockResolvedValue({ id: "prj_1" });
    mocks.db.current = makeDb();
  });

  it("未提供 modelRef 时用默认模型投影能力声明", async () => {
    // 期望值来自 provider 注册表的能力声明：`packages/providers/src/builtin.ts` 里 `viduq3-pro`
    // 声明 `supportsNegativePrompt: true`，契约测试见 negativePromptCapability.test.ts。
    mocks.defaultModelRefForKind.mockReturnValue("vidu::viduq3-pro");
    const response = await GET(request("prj_1", { kind: "video_track", id: "vt_1" }), {
      params: Promise.resolve({ projectId: "prj_1" }),
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      supportsNegativePrompt: true,
      promptLanguage: "auto",
      referenceStrengthSupported: false,
    });
    expect(Array.isArray(body.videoModels)).toBe(true);
    expect(body.videoModels.length).toBeGreaterThan(0);
    expect(mocks.defaultModelRefForKind).toHaveBeenCalledWith(expect.anything(), "prj_1", "video");
  });

  it("video 目标返回生成条可用的 videoModels 列表（含 ref 与 name）", async () => {
    mocks.defaultModelRefForKind.mockReturnValue("vidu::viduq3-pro");
    const response = await GET(request("prj_1", { kind: "video_track", id: "vt_1" }), {
      params: Promise.resolve({ projectId: "prj_1" }),
    });
    const body = (await response.json()) as { videoModels: { ref: string; name: string }[] };
    expect(body.videoModels.some((m) => m.ref === "vidu::viduq3-pro")).toBe(true);
    expect(body.videoModels.every((m) => m.ref.includes("::") && m.name.length > 0)).toBe(true);
  });

  it("分镜默认的 Studio 文生图工作流能够显示模型声明的负面提示词控件", async () => {
    mocks.defaultModelRefForKind.mockReturnValue("comfyui::comfyui-studio-image-t2i:cwf_test");
    const response = await GET(request("prj_1", { kind: "storyboard", id: "sb_1" }), {
      params: Promise.resolve({ projectId: "prj_1" }),
    });
    expect(await response.json()).toMatchObject({ supportsNegativePrompt: true });
  });

  it("image 目标类型不返回 videoModels", async () => {
    mocks.defaultModelRefForKind.mockReturnValue("hailuo-minimax::MiniMax-Text-01");
    const response = await GET(request("prj_1", { kind: "asset", id: "a_1" }), {
      params: Promise.resolve({ projectId: "prj_1" }),
    });
    expect((await response.json()) as { videoModels: unknown[] }).toMatchObject({
      videoModels: [],
    });
  });

  it("modelRef 提供时按候选模型投影，不经过默认解析", async () => {
    const response = await GET(
      request("prj_1", {
        kind: "video_track",
        id: "vt_1",
        modelRef: "hailuo-minimax::MiniMax-Hailuo-2.3",
      }),
      { params: Promise.resolve({ projectId: "prj_1" }) },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      supportsNegativePrompt: false,
      promptLanguage: "auto",
      referenceStrengthSupported: false,
    });
    expect(mocks.defaultModelRefForKind).not.toHaveBeenCalled();
  });

  it("image 目标类型（asset）按 image 模型解析", async () => {
    mocks.defaultModelRefForKind.mockReturnValue("hailuo-minimax::MiniMax-Text-01");
    const response = await GET(request("prj_1", { kind: "asset", id: "a_1" }), {
      params: Promise.resolve({ projectId: "prj_1" }),
    });
    expect(response.status).toBe(200);
    expect(mocks.defaultModelRefForKind).toHaveBeenCalledWith(expect.anything(), "prj_1", "image");
  });

  it("未知模型 ref 投影为全 false（不可达时可选控件不显示但主路径可用）", async () => {
    // 降级契约：ref 解析不到定义时不报错，而是把所有可选能力投影成 false，主生成路径照常可用。
    const response = await GET(
      request("prj_1", { kind: "video_track", id: "vt_1", modelRef: "unknown::nope" }),
      { params: Promise.resolve({ projectId: "prj_1" }) },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      supportsNegativePrompt: false,
      promptLanguage: "auto",
      referenceStrengthSupported: false,
    });
  });

  it("kind 缺失或非法 → 400", async () => {
    const missing = await GET(request("prj_1", { id: "vt_1" }), {
      params: Promise.resolve({ projectId: "prj_1" }),
    });
    expect(missing.status).toBe(400);
    const badKind = await GET(request("prj_1", { kind: "bogus", id: "vt_1" }), {
      params: Promise.resolve({ projectId: "prj_1" }),
    });
    expect(badKind.status).toBe(400);
  });

  it("项目不存在 → 404", async () => {
    mocks.requireProject.mockResolvedValue(null);
    const response = await GET(request("prj_1", { kind: "video_track", id: "vt_1" }), {
      params: Promise.resolve({ projectId: "prj_1" }),
    });
    expect(response.status).toBe(404);
    // 守卫在前：项目不可见时不做任何模型解析。
    expect(mocks.defaultModelRefForKind).not.toHaveBeenCalled();
  });
});
