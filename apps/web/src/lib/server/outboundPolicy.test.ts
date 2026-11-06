import { createServer } from "node:http";
import { getDefaultAutoSelectFamily, setDefaultAutoSelectFamily } from "node:net";
import { describe, expect, it, vi } from "vitest";
import {
  type OutboundPolicyError,
  assertSafeOutboundUrl,
  fetchWithOutboundPolicy,
  isPublicAddress,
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

  it("regression: bracketed IPv6 literals and mapped addresses are judged as addresses, not looked up as names", async () => {
    // publicLookup 对任何名字都返回公网地址：字面量若被当成域名去解析，这些请求就会被放行
    for (const url of [
      "http://[::1]/",
      "http://[fd00::1]/",
      "http://[fe80::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://[::ffff:10.0.0.1]/",
      "http://2130706433/",
    ]) {
      await expect(assertSafeOutboundUrl(url, "remote_media", publicLookup)).rejects.toMatchObject({
        code: "url_forbidden",
      });
    }
    await expect(
      assertSafeOutboundUrl("http://[2606:4700:4700::1111]/", "remote_media", publicLookup),
    ).resolves.toBeInstanceOf(URL);
  });

  it("classifies addresses with the exported isPublicAddress", () => {
    for (const address of [
      "127.0.0.1",
      "10.0.0.1",
      "169.254.169.254",
      "::1",
      "fd00::1",
      "::ffff:7f00:1",
      "::ffff:10.0.0.1",
    ]) {
      expect(isPublicAddress(address)).toBe(false);
    }
    for (const address of ["93.184.216.34", "2606:4700:4700::1111", "::ffff:5db8:d822"]) {
      expect(isPublicAddress(address)).toBe(true);
    }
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

describe("outbound request header hygiene (D-906)", () => {
  const redirectingFetch = (location: string) =>
    vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location } }))
      .mockResolvedValueOnce(new Response("ok"));
  const callerHeaders = {
    Authorization: "Bearer secret",
    Cookie: "sid=1",
    "X-Api-Key": "k",
    "X-Custom": "1",
    Accept: "image/*",
    Range: "bytes=0-9",
    "User-Agent": "muvka",
  };

  it("remote media cross-origin redirects drop authorization, cookie and custom headers", async () => {
    const fetchImpl = redirectingFetch("https://cdn.other.test/x");
    await fetchWithOutboundPolicy("https://media.example.test/a", {
      purpose: "remote_media",
      init: { headers: callerHeaders },
      fetchImpl,
      lookupFn: publicLookup,
    });
    const second = new Headers(fetchImpl.mock.calls[1]?.[1]?.headers);
    expect([...second.keys()].sort()).toEqual(["accept", "range", "user-agent"]);
    // 第一跳仍带完整请求头
    expect(new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(
      "Bearer secret",
    );
  });

  it("keeps the narrowed headers for later hops once an origin change happened", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: "https://cdn.other.test/x" } }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "/y" } }))
      .mockResolvedValueOnce(new Response("ok"));
    await fetchWithOutboundPolicy("https://media.example.test/a", {
      purpose: "remote_media",
      init: { headers: callerHeaders },
      fetchImpl,
      lookupFn: publicLookup,
    });
    expect(new Headers(fetchImpl.mock.calls[2]?.[1]?.headers).has("authorization")).toBe(false);
  });

  it("same-origin redirects keep caller headers", async () => {
    const fetchImpl = redirectingFetch("/b");
    await fetchWithOutboundPolicy("https://media.example.test/a", {
      purpose: "remote_media",
      init: { headers: callerHeaders },
      fetchImpl,
      lookupFn: publicLookup,
    });
    const second = new Headers(fetchImpl.mock.calls[1]?.[1]?.headers);
    expect(second.get("authorization")).toBe("Bearer secret");
    expect(second.get("x-custom")).toBe("1");
  });

  it("strips caller proxy-* headers on every hop in every mode", async () => {
    for (const outboundConfig of [
      { kind: "direct", revision: 0, reason: "mode_direct" } as const,
      {
        kind: "unavailable",
        revision: 0,
        code: "system_proxy_unsupported",
      } as const,
    ]) {
      const fetchImpl = redirectingFetch("/next");
      await fetchWithOutboundPolicy("http://127.0.0.1:9/a", {
        purpose: "provider",
        init: { headers: { "Proxy-Authorization": "Basic ZXZpbA==", "proxy-x": "1", "x-ok": "1" } },
        fetchImpl,
        outboundConfig,
      });
      for (const call of fetchImpl.mock.calls) {
        const headers = new Headers(call[1]?.headers);
        expect([...headers.keys()].filter((key) => key.startsWith("proxy-"))).toEqual([]);
        expect(headers.get("x-ok")).toBe("1");
      }
    }
  });

  it("passes a direct dispatcher to the injected fetch so it can never inherit an environment proxy", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response("ok"));
    await fetchWithOutboundPolicy("http://127.0.0.1:9/a", {
      purpose: "provider",
      fetchImpl,
      outboundConfig: { kind: "direct", revision: 0, reason: "mode_direct" },
    });
    expect((fetchImpl.mock.calls[0]?.[1] as { dispatcher?: unknown }).dispatcher).toBeDefined();
  });
});
