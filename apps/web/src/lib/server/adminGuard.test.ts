import { afterEach, expect, it, vi } from "vitest";
import { authorizeComfyWorkflowManager, authorizeSystemAdmin } from "./adminGuard";

const baseUser = {
  id: "usr_1",
  name: "owner",
  passwordHash: "hash",
  role: "admin",
  locale: "en",
  createdAt: 1,
};
afterEach(() => vi.unstubAllEnvs());

it("denies administration in user preview and in compiled local mode", () => {
  expect(authorizeSystemAdmin(baseUser, true).ok).toBe(false);
  vi.stubEnv("NEXT_PUBLIC_MARKARTLAND_DEPLOYMENT", "local");
  expect(authorizeSystemAdmin(baseUser).ok).toBe(false);
});

it("regression: system administration distinguishes unauthenticated, ordinary, and admin users", async () => {
  const unauthenticated = authorizeSystemAdmin(null);
  expect(unauthenticated.ok).toBe(false);
  if (!unauthenticated.ok) expect(unauthenticated.response.status).toBe(401);

  const ordinary = authorizeSystemAdmin({ ...baseUser, role: "user" });
  expect(ordinary.ok).toBe(false);
  if (!ordinary.ok) expect(ordinary.response.status).toBe(403);

  const admin = authorizeSystemAdmin(baseUser);
  expect(admin.ok).toBe(true);
});

it("comfy workflow manager: local edition lets any signed-in user in, server edition stays admin-only", () => {
  const ordinary = { ...baseUser, role: "user" };
  const unauthenticated = authorizeComfyWorkflowManager(null);
  expect(unauthenticated.ok).toBe(false);
  if (!unauthenticated.ok) expect(unauthenticated.response.status).toBe(401);

  // 服务器发行：普通用户与预览态管理员仍是 403，管理员通过。
  const serverOrdinary = authorizeComfyWorkflowManager(ordinary);
  expect(serverOrdinary.ok).toBe(false);
  if (!serverOrdinary.ok) expect(serverOrdinary.response.status).toBe(403);
  expect(authorizeComfyWorkflowManager(baseUser, true).ok).toBe(false);
  expect(authorizeComfyWorkflowManager(baseUser).ok).toBe(true);

  // 本地 / 试用发行：已登录即可，未登录仍是 401。
  vi.stubEnv("NEXT_PUBLIC_MARKARTLAND_DEPLOYMENT", "local");
  expect(authorizeComfyWorkflowManager(ordinary).ok).toBe(true);
  expect(authorizeComfyWorkflowManager(ordinary, true).ok).toBe(true);
  const localAnonymous = authorizeComfyWorkflowManager(null);
  expect(localAnonymous.ok).toBe(false);
  if (!localAnonymous.ok) expect(localAnonymous.response.status).toBe(401);
  vi.unstubAllEnvs();
  vi.stubEnv("NEXT_PUBLIC_MARKARTLAND_EDITION", "trial");
  expect(authorizeComfyWorkflowManager(ordinary).ok).toBe(true);
  // 全局管理员判定语义不变：本地发行依旧不承认管理员。
  expect(authorizeSystemAdmin(baseUser).ok).toBe(false);
});
