import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `DELETE /api/comfy-files/[fileId]` 的授权契约（D-110），与同级列表 / 导入路由同口径：
 * 服务器发行仅管理员；本地 / 试用发行任意已登录用户；未登录一律 401。
 */

const mocks = vi.hoisted(() => ({
  currentUser: vi.fn(),
  deleteFile: vi.fn(),
}));
vi.mock("@/lib/server/auth", () => ({ currentUser: mocks.currentUser }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: {} }) }));
vi.mock("@/lib/server/dataObjects/systemConfigCommands", () => ({
  deleteComfyWorkflowFile: mocks.deleteFile,
}));

const { DELETE } = await import("./route");

const admin = { id: "usr_a", name: "a", role: "admin" };
const ordinary = { id: "usr_u", name: "u", role: "user" };
const ctx = { params: Promise.resolve({ fileId: "cf_1" }) };
const call = () => DELETE(new Request("http://localhost/api/comfy-files/cf_1"), ctx);

beforeEach(() => {
  mocks.currentUser.mockReset();
  mocks.deleteFile.mockReset();
});
afterEach(() => vi.unstubAllEnvs());

describe("server edition", () => {
  it("anonymous 401, ordinary user 403, admin 200", async () => {
    mocks.currentUser.mockResolvedValue(null);
    expect((await call()).status).toBe(401);
    mocks.currentUser.mockResolvedValue(ordinary);
    expect((await call()).status).toBe(403);
    expect(mocks.deleteFile).not.toHaveBeenCalled();
    mocks.currentUser.mockResolvedValue(admin);
    expect((await call()).status).toBe(200);
    expect(mocks.deleteFile).toHaveBeenCalledWith({}, "cf_1");
  });
});

describe("local edition", () => {
  it("ordinary signed-in user can delete, anonymous still 401", async () => {
    vi.stubEnv("NEXT_PUBLIC_MARKARTLAND_DEPLOYMENT", "local");
    mocks.currentUser.mockResolvedValue(ordinary);
    expect((await call()).status).toBe(200);
    mocks.currentUser.mockResolvedValue(null);
    expect((await call()).status).toBe(401);
  });
});
