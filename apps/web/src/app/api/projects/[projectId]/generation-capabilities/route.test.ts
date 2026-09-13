import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireProject: vi.fn(),
  defaultModelRefForKind: vi.fn(),
}));

vi.mock("@/lib/server/guard", () => ({ requireProject: mocks.requireProject }));
vi.mock("@/lib/server/context", () => ({
  serverContext: vi.fn(() => ({ db: {} })),
}));
vi.mock("@/lib/server/defaultModels", () => ({
  defaultModelRefForKind: mocks.defaultModelRefForKind,
}));

import { GET } from "./route";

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
  });

  it("未提供 modelRef 时用默认模型投影能力声明", async () => {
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
    expect(mocks.defaultModelRefForKind).not.toHaveBeenCalled();
  });
});
