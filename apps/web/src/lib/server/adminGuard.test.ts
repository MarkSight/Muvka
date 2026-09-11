import { afterEach, expect, it, vi } from "vitest";
import { authorizeSystemAdmin } from "./adminGuard";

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
