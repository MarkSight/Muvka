import { createServer } from "node:http";
import { getDefaultAutoSelectFamily, setDefaultAutoSelectFamily } from "node:net";
import { describe, expect, it, vi } from "vitest";
import {
  type OutboundPolicyError,
  assertSafeOutboundUrl,
  fetchWithOutboundPolicy,
  providerPolicyFetch,
  resolveSafeOutboundTarget,
} from "./outboundPolicy";

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

// 只在最终 TCP 连接边界把经策略验证的公网 IP 接到本地 fixture；DNS、Node 地址族选择、
// lookup 回调和 HTTP 流均使用真实实现。不会访问公网。复盘：2026-09-30-audit-media-dns.md。
type TcpConnect = (this: unknown, request: unknown, address: string, port: number) => number;
type TcpBinding = { TCP: { prototype: { connect: TcpConnect; connect6: TcpConnect } } };

describe("regression: Node 默认地址族选择下公网固定下载失败（2026-09-30）", () => {
  it.each([
    { family: 4, address: "93.184.216.34", loopback: "127.0.0.1", auto: true },
    { family: 6, address: "2001:4860:4860::8888", loopback: "::1", auto: true },
    { family: 4, address: "93.184.216.34", loopback: "127.0.0.1", auto: false },
    { family: 6, address: "2001:4860:4860::8888", loopback: "::1", auto: false },
  ])("真实 IPv$family transport 在 autoSelectFamily=$auto 时只连接已验证IP", async (fixture) => {
    const server = createServer((request, response) => {
      response.end(JSON.stringify({ path: request.url, host: request.headers.host }));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, fixture.loopback, resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture 未监听 TCP 端口");
    const port = address.port;
    const previousAuto = getDefaultAutoSelectFamily();
    const binding = (process as unknown as { binding(name: string): TcpBinding }).binding(
      "tcp_wrap",
    );
    const method = fixture.family === 4 ? "connect" : "connect6";
    const original = binding.TCP.prototype[method];
    const connectedAddresses: string[] = [];
    const connect = vi.spyOn(binding.TCP.prototype, method).mockImplementation(function (
      this: unknown,
      req,
      ip,
      targetPort,
    ) {
      connectedAddresses.push(ip);
      // 未经预期验证的连接直接拒绝，fixture 不可能代测真实外部请求。
      if (ip !== fixture.address || targetPort !== port)
        throw new Error("unexpected outbound connect");
      return original.call(this, req, fixture.loopback, targetPort);
    });
    const lookupFn = vi.fn(async () => [{ address: fixture.address, family: fixture.family }]);
    try {
      setDefaultAutoSelectFamily(fixture.auto);
      const result = await fetchWithOutboundPolicy(`http://pinned.audit.invalid:${port}/media`, {
        purpose: "remote_media",
        lookupFn,
        timeoutMs: 2_000,
      });
      expect(await result.json()).toEqual({ path: "/media", host: `pinned.audit.invalid:${port}` });
      expect(lookupFn).toHaveBeenCalledExactlyOnceWith("pinned.audit.invalid");
      expect(connectedAddresses).toEqual([fixture.address]);
    } finally {
      connect.mockRestore();
      setDefaultAutoSelectFamily(previousAuto);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("outbound URL policy", () => {
  it.each([302, 307, 308])(
    "拒绝 provider 跨源 %i 重定向，凭据与请求体不发送到目标",
    async (status) => {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response(null, { status, headers: { location: "https://other.test/collect" } }),
        )
        .mockResolvedValueOnce(new Response("leaked"));
      await expect(
        fetchWithOutboundPolicy("https://provider.test/jobs", {
          purpose: "provider",
          init: {
            method: "POST",
            headers: { Authorization: "Bearer test-secret" },
            body: "private prompt",
          },
          fetchImpl,
        }),
      ).rejects.toMatchObject({ code: "url_forbidden" });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    },
  );

  it("同源 provider 重定向保留认证和请求体", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(null, { status: 307, headers: { location: "/jobs/new" } }),
      )
      .mockResolvedValueOnce(new Response("ok"));
    const result = await fetchWithOutboundPolicy("https://provider.test/jobs", {
      purpose: "provider",
      init: {
        method: "POST",
        headers: { Authorization: "Bearer test-secret" },
        body: "private prompt",
      },
      fetchImpl,
    });
    expect(await result.text()).toBe("ok");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(String(fetchImpl.mock.calls[1]?.[0])).toBe("https://provider.test/jobs/new");
    expect(fetchImpl.mock.calls[1]?.[1]).toMatchObject({
      method: "POST",
      body: "private prompt",
      headers: { Authorization: "Bearer test-secret" },
    });
  });

  it("allows public media and explicitly configured local providers", async () => {
    await expect(
      assertSafeOutboundUrl("https://media.example.test/a.png", "remote_media", publicLookup),
    ).resolves.toBeInstanceOf(URL);
    await expect(
      assertSafeOutboundUrl("http://127.0.0.1:8188", "provider"),
    ).resolves.toBeInstanceOf(URL);
  });

  it("rejects credentials, private media addresses, and link-local targets", async () => {
    await expect(
      assertSafeOutboundUrl("https://user:pass@example.test/a", "remote_media", publicLookup),
    ).rejects.toMatchObject({ code: "url_forbidden" });
    await expect(
      assertSafeOutboundUrl("http://127.0.0.1/private", "remote_media"),
    ).rejects.toMatchObject({ code: "url_forbidden" });
    await expect(
      assertSafeOutboundUrl("http://169.254.169.254/latest", "remote_media"),
    ).rejects.toMatchObject({ code: "url_forbidden" });
  });

  it("revalidates every redirect and refuses a public-to-private redirect", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: "http://127.0.0.1/private" } }),
      );
    await expect(
      fetchWithOutboundPolicy("https://media.example.test/a", {
        purpose: "remote_media",
        fetchImpl,
        lookupFn: publicLookup,
      }),
    ).rejects.toMatchObject({ code: "url_forbidden" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("pins remote media to the same public address that passed policy validation", async () => {
    await expect(
      resolveSafeOutboundTarget("https://public.example/media", "remote_media", publicLookup),
    ).resolves.toMatchObject({
      url: expect.any(URL),
      pinnedAddress: { address: "93.184.216.34", family: 4 },
    });
    await expect(
      resolveSafeOutboundTarget("https://mixed.example/media", "remote_media", async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ]),
    ).rejects.toMatchObject({ code: "url_forbidden" });
  });

  it("honors the caller deadline for provider model requests", async () => {
    const caller = new AbortController();
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response("ok"));
    vi.stubGlobal("fetch", fetchImpl);

    try {
      await expect(
        providerPolicyFetch("http://127.0.0.1:8000/v1/chat/completions", {
          signal: caller.signal,
        }),
      ).resolves.toMatchObject({ status: 200 });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(String(fetchImpl.mock.calls[0]?.[0])).toBe(
        "http://127.0.0.1:8000/v1/chat/completions",
      );
      expect((fetchImpl.mock.calls[0]?.[1] as RequestInit | undefined)?.signal).toBe(caller.signal);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
