/**
 * `/api/settings/network/test` 的契约（D-910）：经生产同一出站入口、用草稿构建的有效配置探测目标；
 * 不带 provider 凭证；私网补充目标 `policy_rejected` 且不开代理连接；结果只含 origin / 码 / 状态。
 *
 * 出站入口用 `vi.fn` 包一层真实实现（默认透传），个别用例改成返回响应或抛指定错误，不访问外网。
 */
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ currentUser: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ currentUser: mocks.currentUser }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/server/outboundPolicy", { spy: true });

const { BUILTIN_PROVIDERS } = await import("@muvka/providers");
const outbound = await import("@/lib/server/outboundPolicy");
const { OutboundProxyError, OutboundPolicyError } = outbound;
const fetchSpy = vi.mocked(outbound.fetchWithOutboundPolicy);
const realFetch = fetchSpy.getMockImplementation() as typeof outbound.fetchWithOutboundPolicy;
const { createDb, runMigrations, providerConfigs } = await import("@muvka/db");
const db = createDb(":memory:");
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db }) }));
runMigrations(db);

const { saveOutboundNetworkSettings } = await import(
  "@/lib/server/dataObjects/systemConfigCommands"
);
const { POST } = await import("./route");

const admin = { id: "usr_a", name: "a", role: "admin" };
const ordinary = { id: "usr_u", name: "u", role: "user" };

const draft = (overrides: Record<string, unknown> = {}) => ({
  mode: "custom",
  custom: {
    scheme: "http",
    host: "127.0.0.1",
    port: 3128,
    username: "alice",
    password: "draft-secret-pw",
  },
  bypass: [],
  remoteMedia: "proxy",
  ...overrides,
});

function post(body: unknown) {
  return POST(
    new Request("http://localhost/api/settings/network/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

function seedSystemConnection(baseUrl: string) {
  const def = BUILTIN_PROVIDERS.find((candidate) =>
    candidate.inputs.some((input) => input.key === "baseUrl" && !input.fixed),
  );
  if (!def) throw new Error("no builtin provider with an editable baseUrl");
  db.insert(providerConfigs)
    .values({
      id: `cfg_${def.id}`,
      providerId: def.id,
      userId: null,
      enabled: true,
      inputValues: { baseUrl },
    })
    .run();
}

beforeEach(() => {
  mocks.currentUser.mockReset();
  mocks.currentUser.mockResolvedValue(admin);
  db.delete(providerConfigs).run();
  db.$client.prepare("DELETE FROM settings WHERE key = 'outbound_network'").run();
  fetchSpy.mockClear();
  fetchSpy.mockImplementation(realFetch);
});
afterEach(() => vi.unstubAllEnvs());

describe("authorization", () => {
  it("anonymous 401, ordinary user 403 on the server edition, ordinary user allowed locally", async () => {
    mocks.currentUser.mockResolvedValue(null);
    expect((await post({ draft: draft() })).status).toBe(401);
    mocks.currentUser.mockResolvedValue(ordinary);
    expect((await post({ draft: draft() })).status).toBe(403);
    vi.stubEnv("NEXT_PUBLIC_MUVKA_DEPLOYMENT", "local");
    expect((await post({ draft: draft() })).status).toBe(200);
  });
});

describe("test targets and execution", () => {
  it("tests enabled system connection origins through the draft proxy without provider credentials", async () => {
    seedSystemConnection("https://llm.example.com/v1");
    fetchSpy.mockResolvedValue(new Response(null, { status: 204 }));
    const response = await post({ draft: draft() });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.effective).toEqual({
      kind: "proxy",
      httpProxy: "http://127.0.0.1:3128",
      httpsProxy: "http://127.0.0.1:3128",
    });
    expect(body.results).toHaveLength(1);
    expect(body.results[0]).toMatchObject({
      target: "https://llm.example.com",
      purpose: "provider",
      outcome: "ok",
      httpStatus: 204,
    });
    const [url, options] = fetchSpy.mock.calls[0] as [
      string,
      { purpose: string; init?: RequestInit; outboundConfig: { kind: string } },
    ];
    expect(url).toBe("https://llm.example.com/v1");
    expect(options.purpose).toBe("provider");
    expect(options.outboundConfig.kind).toBe("proxy");
    // 不带任何凭证头
    expect(new Headers(options.init?.headers).has("authorization")).toBe(false);
  });

  it("uses the saved password when the draft sends the mask or nothing", async () => {
    const saved = saveOutboundNetworkSettings(
      db,
      {
        expectedRevision: 0,
        mode: "custom",
        custom: {
          scheme: "http",
          host: "127.0.0.1",
          port: 3128,
          username: "alice",
          password: "stored-pw-value",
        },
        bypass: [],
        remoteMedia: "proxy",
      },
      "usr_a",
    );
    expect(saved.ok).toBe(true);
    seedSystemConnection("https://llm.example.com/v1");
    fetchSpy.mockResolvedValue(new Response(null, { status: 200 }));
    await post({ draft: draft({ custom: { ...draft().custom, password: "•••" } }) });
    const config = (
      fetchSpy.mock.calls[0]?.[1] as {
        outboundConfig: { https: { auth: { password: string } } };
      }
    ).outboundConfig;
    expect(config.https.auth.password).toBe("stored-pw-value");
  });

  it("private extra targets report policy_rejected and open no proxy connection", async () => {
    let connections = 0;
    const proxy = createServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const port = (proxy.address() as AddressInfo).port;
    try {
      const response = await post({
        draft: draft({ custom: { ...draft().custom, port } }),
        targets: ["http://127.0.0.1:1/x", "http://10.0.0.5/x", "http://169.254.169.254/latest"],
      });
      const body = await response.json();
      expect(body.results.map((result: { outcome: string }) => result.outcome)).toEqual([
        "policy_rejected",
        "policy_rejected",
        "policy_rejected",
      ]);
      expect(connections).toBe(0);
    } finally {
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });

  it("rejects more than three extra targets and non-http targets with 400", async () => {
    const tooMany = await post({
      draft: draft(),
      targets: ["https://a.example", "https://b.example", "https://c.example", "https://d.example"],
    });
    expect(tooMany.status).toBe(400);
    const notHttp = await post({ draft: draft(), targets: ["ftp://files.example/x"] });
    expect(notHttp.status).toBe(400);
    expect(
      (await post({ draft: { mode: "custom", custom: null, bypass: [], remoteMedia: "proxy" } }))
        .status,
    ).toBe(400);
  });

  it("returns an empty result list when there is nothing to test", async () => {
    const response = await post({ draft: draft({ mode: "direct", custom: null }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ effective: { kind: "direct" }, results: [] });
  });

  it("maps proxy failures to stable outcome codes", async () => {
    seedSystemConnection("https://llm.example.com/v1");
    for (const code of [
      "proxy_unreachable",
      "proxy_auth_failed",
      "proxy_tunnel_refused",
    ] as const) {
      fetchSpy.mockRejectedValueOnce(
        new OutboundProxyError(code, code === "proxy_tunnel_refused" ? { status: 403 } : undefined),
      );
      const body = await (await post({ draft: draft() })).json();
      expect(body.results[0]).toMatchObject({
        outcome: code,
        ...(code === "proxy_tunnel_refused" ? { httpStatus: 403 } : {}),
      });
    }
  });

  it("maps the unified redirect refusal to policy_rejected（D-1506）", async () => {
    seedSystemConnection("https://llm.example.com/v1");
    fetchSpy.mockRejectedValueOnce(new OutboundPolicyError("redirect_cross_origin_blocked"));
    const body = await (await post({ draft: draft() })).json();
    expect(body.results[0]).toMatchObject({ outcome: "policy_rejected" });
  });

  it("results contain origins and codes only, never bodies, usernames or passwords", async () => {
    seedSystemConnection("https://llm.example.com/v1");
    fetchSpy.mockRejectedValue(
      new Error(
        "upstream said: body-secret alice draft-secret-pw https://llm.example.com/v1?key=k",
      ),
    );
    const response = await post({ draft: draft() });
    const text = await response.text();
    for (const leaked of ["body-secret", "alice", "draft-secret-pw", "key=k", "/v1"]) {
      expect(text).not.toContain(leaked);
    }
    expect(JSON.parse(text).results[0]).toMatchObject({
      target: "https://llm.example.com",
      outcome: "target_unreachable",
    });
  });
});
