import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireProject: vi.fn(),
  previewObjectPromptBasis: vi.fn(),
}));

vi.mock("@/lib/server/guard", () => ({ requireProject: mocks.requireProject }));
vi.mock("@/lib/server/context", () => ({
  serverContext: vi.fn(() => ({ db: {} })),
}));
vi.mock("@/lib/server/promptGeneration", async () => {
  const actual = await vi.importActual<typeof import("@/lib/server/promptGeneration")>(
    "@/lib/server/promptGeneration",
  );
  return { ...actual, previewObjectPromptBasis: mocks.previewObjectPromptBasis };
});

import { PromptGenerationError } from "@/lib/server/promptGeneration";
import { GET } from "./route";

function request(projectId: string, query: Record<string, string>) {
  const search = new URLSearchParams(query).toString();
  return new Request(`http://localhost/api/projects/${projectId}/prompts/preview?${search}`);
}

const FAKE_PREVIEW = {
  manifest: {
    version: 1,
    target: { kind: "storyboard", id: "sb_1" },
    nodes: [],
    receipts: [],
    closed: true,
    fingerprint: "fp_manifest",
  },
  referenceMap: {},
  currentPromptFingerprint: "fp_current",
};

describe("D-025 GET /prompts/preview 只读依据预览", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireProject.mockResolvedValue({ id: "prj_1" });
  });

  it("kind/id 合法时返回 previewObjectPromptBasis 的结果，不做任何写入", async () => {
    mocks.previewObjectPromptBasis.mockReturnValue(FAKE_PREVIEW);
    const response = await GET(request("prj_1", { kind: "storyboard", id: "sb_1" }), {
      params: Promise.resolve({ projectId: "prj_1" }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(FAKE_PREVIEW);
    expect(mocks.previewObjectPromptBasis).toHaveBeenCalledWith(
      expect.anything(),
      "prj_1",
      { kind: "storyboard", id: "sb_1" },
      null,
      null,
    );
  });

  it("透传 authoringModel 与 translateTo 查询参数", async () => {
    mocks.previewObjectPromptBasis.mockReturnValue(FAKE_PREVIEW);
    await GET(
      request("prj_1", {
        kind: "asset",
        id: "a_1",
        authoringModel: "openai::gpt-5",
        translateTo: "en",
      }),
      { params: Promise.resolve({ projectId: "prj_1" }) },
    );
    expect(mocks.previewObjectPromptBasis).toHaveBeenCalledWith(
      expect.anything(),
      "prj_1",
      { kind: "asset", id: "a_1" },
      "openai::gpt-5",
      "en",
    );
  });

  it("kind 缺失或非法、id 缺失 → 400，不调用 previewObjectPromptBasis", async () => {
    const missingKind = await GET(request("prj_1", { id: "sb_1" }), {
      params: Promise.resolve({ projectId: "prj_1" }),
    });
    expect(missingKind.status).toBe(400);
    const badKind = await GET(request("prj_1", { kind: "bogus", id: "sb_1" }), {
      params: Promise.resolve({ projectId: "prj_1" }),
    });
    expect(badKind.status).toBe(400);
    const missingId = await GET(request("prj_1", { kind: "storyboard" }), {
      params: Promise.resolve({ projectId: "prj_1" }),
    });
    expect(missingId.status).toBe(400);
    expect(mocks.previewObjectPromptBasis).not.toHaveBeenCalled();
  });

  it("项目不存在 → 404", async () => {
    mocks.requireProject.mockResolvedValue(null);
    const response = await GET(request("prj_1", { kind: "storyboard", id: "sb_1" }), {
      params: Promise.resolve({ projectId: "prj_1" }),
    });
    expect(response.status).toBe(404);
    expect(mocks.previewObjectPromptBasis).not.toHaveBeenCalled();
  });

  it("prompt_target_not_found → 404，其余 PromptGenerationError → 400", async () => {
    mocks.previewObjectPromptBasis.mockImplementation(() => {
      throw new PromptGenerationError("prompt_target_not_found", "分镜不存在。");
    });
    const notFound = await GET(request("prj_1", { kind: "storyboard", id: "sb_missing" }), {
      params: Promise.resolve({ projectId: "prj_1" }),
    });
    expect(notFound.status).toBe(404);
    expect(await notFound.json()).toEqual({
      error: "prompt_target_not_found",
      message: "分镜不存在。",
    });

    mocks.previewObjectPromptBasis.mockImplementation(() => {
      throw new PromptGenerationError("prompt_blocking_invalid", "走位数据无效，已保留原提示词。");
    });
    const invalid = await GET(request("prj_1", { kind: "storyboard", id: "sb_1" }), {
      params: Promise.resolve({ projectId: "prj_1" }),
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({
      error: "prompt_blocking_invalid",
      message: "走位数据无效，已保留原提示词。",
    });
  });

  it("非 PromptGenerationError 的意外异常 → 400 prompt_generation_failed", async () => {
    mocks.previewObjectPromptBasis.mockImplementation(() => {
      throw new Error("boom");
    });
    const response = await GET(request("prj_1", { kind: "storyboard", id: "sb_1" }), {
      params: Promise.resolve({ projectId: "prj_1" }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "prompt_generation_failed", message: "boom" });
  });
});
