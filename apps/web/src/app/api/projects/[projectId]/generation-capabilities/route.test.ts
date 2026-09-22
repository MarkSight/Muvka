import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { createDb, runMigrations, users } from "@markartland/db";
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
 * The projection now resolves definitions for the PROJECT OWNER (D-005), so a
 * bare `{}` db stub is no longer a faithful fixture — a real migrated database
 * with one owning user is used instead.
 */
/**
 * Walk up from this test file until the repo root (the folder holding
 * `packages/db/drizzle`) is found. Counting `..` segments is brittle: this test
 * lives eight directories deep, and an off-by-one produces an unhelpful
 * "Migrations folder not found" instead of a real assertion failure.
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

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(repoRoot(), "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_owner", name: "owner", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  return db;
}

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
