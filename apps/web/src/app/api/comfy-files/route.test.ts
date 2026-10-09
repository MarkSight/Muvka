import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `/api/comfy-files` 的授权契约（D-110）：
 * 服务器发行仅管理员；本地 / 试用发行任意已登录用户；未登录一律 401。
 *
 * 真实 SQLite（`:memory:`）+ 真实路由；只打桩会话（`currentUser`）、`next/headers` 的 cookie
 * 与后台适配（适配本身由 `comfyAdapt` 自己的测试覆盖）。
 */

const mocks = vi.hoisted(() => ({
  currentUser: vi.fn(),
  preview: { value: undefined as string | undefined },
  adapt: vi.fn(async () => undefined),
}));
vi.mock("@/lib/server/auth", () => ({ currentUser: mocks.currentUser }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === "mal_admin_preview" && mocks.preview.value
        ? { value: mocks.preview.value }
        : undefined,
  }),
}));
vi.mock("@/lib/server/comfyAdapt", () => ({ adaptComfyWorkflow: mocks.adapt }));

const { createDb, runMigrations } = await import("@markartland/db");
const db = createDb(":memory:");
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db }) }));
runMigrations(db);

const { GET, POST } = await import("./route");

const admin = { id: "usr_a", name: "a", role: "admin" };
const ordinary = { id: "usr_u", name: "u", role: "user" };

function post(body: unknown) {
  return new Request("http://localhost/api/comfy-files", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
const workflow = { name: "flow", kind: "image", json: '{"1":{"class_type":"X","inputs":{}}}' };

beforeEach(() => {
  mocks.currentUser.mockReset();
  mocks.preview.value = undefined;
});
afterEach(() => vi.unstubAllEnvs());

describe("server edition", () => {
  it("anonymous gets 401, ordinary user 403, admin 200", async () => {
    mocks.currentUser.mockResolvedValue(null);
    expect((await GET()).status).toBe(401);
    expect((await POST(post(workflow))).status).toBe(401);

    mocks.currentUser.mockResolvedValue(ordinary);
    expect((await GET()).status).toBe(403);
    expect((await POST(post(workflow))).status).toBe(403);

    mocks.currentUser.mockResolvedValue(admin);
    expect((await GET()).status).toBe(200);
    expect((await POST(post(workflow))).status).toBe(200);
  });
});

describe("local and trial editions", () => {
  it.each([
    ["NEXT_PUBLIC_MARKARTLAND_DEPLOYMENT", "local"],
    ["NEXT_PUBLIC_MARKARTLAND_EDITION", "trial"],
  ])("any signed-in user can list and import (%s)", async (key, value) => {
    vi.stubEnv(key, value);
    mocks.currentUser.mockResolvedValue(ordinary);
    const created = await POST(post({ ...workflow, name: `flow-${value}` }));
    expect(created.status).toBe(200);
    const { file } = (await created.json()) as { file: { id: string } };
    const listed = await GET();
    expect(listed.status).toBe(200);
    const { files } = (await listed.json()) as {
      files: { id: string; generationFamily: string | null }[];
    };
    expect(files.some((row) => row.id === file.id)).toBe(true);
    // 族标注随行返回（2026-10-09 族选档 D-006）；未登记族的个人工作流为 null。
    expect(files.find((row) => row.id === file.id)?.generationFamily).toBeNull();
  });

  it("anonymous still gets 401", async () => {
    vi.stubEnv("NEXT_PUBLIC_MARKARTLAND_DEPLOYMENT", "local");
    mocks.currentUser.mockResolvedValue(null);
    expect((await GET()).status).toBe(401);
    expect((await POST(post(workflow))).status).toBe(401);
  });
});
