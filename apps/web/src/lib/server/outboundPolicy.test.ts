import { describe, expect, it, vi } from "vitest";
import {
  type OutboundPolicyError,
  assertSafeOutboundUrl,
  fetchWithOutboundPolicy,
  providerPolicyFetch,
  resolveSafeOutboundTarget,
} from "./outboundPolicy";

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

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
