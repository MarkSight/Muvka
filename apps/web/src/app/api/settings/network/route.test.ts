/**
 * `/api/settings/network` 的授权与数据契约（D-909）：服务器发行仅管理员、本地 / 试用发行任意已登录用户、
 * 未登录 401；密码永不回显（GET / PUT 的 200、400、409 都不含提交的值）；逐行直连规则错误；revision 冲突 409。
 *
 * 真实 SQLite（`:memory:`）+ 真实路由与保存命令；只打桩会话、`next/headers` 的 cookie 与进程级系统代理探测。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  currentUser: vi.fn(),
  preview: { value: undefined as string | undefined },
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

const { createDb, runMigrations } = await import("@muvka/db");
const db = createDb(":memory:");
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db }) }));
runMigrations(db);

const { publishOutboundNetworkState, resetOutboundNetworkStateForTests } = await import(
  "@/lib/server/outboundNetworkSettings"
);
const { GET, PUT } = await import("./route");

const admin = { id: "usr_a", name: "a", role: "admin" };
const ordinary = { id: "usr_u", name: "u", role: "user" };

function put(body: unknown) {
  return new Request("http://localhost/api/settings/network", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const customBody = (overrides: Record<string, unknown> = {}) => ({
  expectedRevision: 0,
  mode: "custom",
  custom: {
    scheme: "http",
    host: "127.0.0.1",
    port: 7890,
    username: "alice",
    password: "p4ss-secret-value",
  },
  bypass: ["intranet.example.com"],
  remoteMedia: "proxy",
  ...overrides,
});

beforeEach(() => {
  mocks.currentUser.mockReset();
  mocks.preview.value = undefined;
  db.$client.prepare("DELETE FROM settings WHERE key = 'outbound_network'").run();
  resetOutboundNetworkStateForTests();
  publishOutboundNetworkState(db, {
    readSystem: async () => ({
      snapshot: {
        platform: "other",
        source: "environment",
        http: { host: "env-proxy.example", port: 8080, hasAuth: true },
        https: null,
        bypass: [],
        ignoredBypass: 0,
        unsupported: [],
        readAt: 1,
      },
      credentials: { http: { username: "envuser", password: "env-secret-pw" }, https: null },
    }),
  });
});
afterEach(() => vi.unstubAllEnvs());

describe("authorization", () => {
  it("server edition: anonymous 401, ordinary user 403, admin 200, admin preview 403", async () => {
    mocks.currentUser.mockResolvedValue(null);
    expect((await GET()).status).toBe(401);
    expect((await PUT(put(customBody()))).status).toBe(401);

    mocks.currentUser.mockResolvedValue(ordinary);
    expect((await GET()).status).toBe(403);
    expect((await PUT(put(customBody()))).status).toBe(403);

    mocks.preview.value = "1";
    mocks.currentUser.mockResolvedValue(admin);
    expect((await GET()).status).toBe(403);
    mocks.preview.value = undefined;
    expect((await GET()).status).toBe(200);
  });

  it.each([
    ["NEXT_PUBLIC_MUVKA_DEPLOYMENT", "local"],
    ["NEXT_PUBLIC_MUVKA_EDITION", "trial"],
  ])(
    "local and trial editions (%s=%s): any signed-in user can read and write, anonymous 401",
    async (name, value) => {
      vi.stubEnv(name, value);
      mocks.currentUser.mockResolvedValue(null);
      expect((await GET()).status).toBe(401);
      mocks.currentUser.mockResolvedValue(ordinary);
      expect((await GET()).status).toBe(200);
      const saved = await PUT(put(customBody()));
      expect(saved.status).toBe(200);
    },
  );
});

describe("GET and PUT contract", () => {
  it("returns a masked password and only hasAuth for environment credentials", async () => {
    mocks.currentUser.mockResolvedValue(admin);
    const saved = await PUT(put(customBody()));
    expect(saved.status).toBe(200);
    const response = await GET();
    const text = await response.text();
    expect(text).not.toContain("p4ss-secret-value");
    expect(text).not.toContain("env-secret-pw");
    expect(text).not.toContain("envuser");
    const body = JSON.parse(text);
    expect(body.settings).toMatchObject({
      mode: "custom",
      revision: 1,
      custom: {
        host: "127.0.0.1",
        port: 7890,
        username: "alice",
        passwordSet: true,
        password: "•••",
      },
    });
    // 系统快照里只有 hasAuth，没有任何凭证字段
    expect(body.system).toBeTypeOf("object");
    expect(JSON.stringify(body.system)).not.toMatch(/password|username|credentials/);
    expect(body.builtinDirect).toContain("localhost");
  });

  it("PUT responses never echo the submitted password", async () => {
    mocks.currentUser.mockResolvedValue(admin);
    const password = "echo-me-never-123";
    const ok = await PUT(put(customBody({ custom: { ...customBody().custom, password } })));
    expect(ok.status).toBe(200);
    expect(await ok.text()).not.toContain(password);

    const stale = await PUT(
      put(customBody({ expectedRevision: 0, custom: { ...customBody().custom, password } })),
    );
    expect(stale.status).toBe(409);
    expect(await stale.text()).not.toContain(password);

    const invalid = await PUT(
      put(
        customBody({ expectedRevision: 1, custom: { ...customBody().custom, password, port: 0 } }),
      ),
    );
    expect(invalid.status).toBe(400);
    expect(await invalid.text()).not.toContain(password);
  });

  it("invalid input returns 400 with per-line bypass errors", async () => {
    mocks.currentUser.mockResolvedValue(admin);
    const response = await PUT(put(customBody({ bypass: ["ok.example.com", "not a rule !!"] })));
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe("invalid_input");
    expect(body.fields).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: "bypass.1" })]),
    );
    expect((await PUT(put("not an object"))).status).toBe(400);
  });

  it("a stale revision returns 409 with the current revision", async () => {
    mocks.currentUser.mockResolvedValue(admin);
    expect((await PUT(put(customBody()))).status).toBe(200);
    const stale = await PUT(put(customBody({ expectedRevision: 0 })));
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: "version_conflict", currentRevision: 1 });
  });

  it("keeps the saved password when the masked value is sent back", async () => {
    mocks.currentUser.mockResolvedValue(admin);
    await PUT(put(customBody()));
    const again = await PUT(
      put(
        customBody({
          expectedRevision: 1,
          custom: { ...customBody().custom, password: "•••" },
        }),
      ),
    );
    expect(again.status).toBe(200);
    expect((await again.json()).settings.custom).toMatchObject({ passwordSet: true });
  });
});
