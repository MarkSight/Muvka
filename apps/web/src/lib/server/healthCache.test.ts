import { BUILTIN_PROVIDERS, type ConnectionStatus } from "@muvka/providers";
import type { ProviderConfig } from "@muvka/shared";
import { afterEach, describe, expect, it, vi } from "vitest";

const policyFetch = vi.hoisted(() => vi.fn());
vi.mock("./outboundPolicy", () => ({ providerPolicyFetch: policyFetch }));

import {
  cachedConnectionSnapshot,
  clearSharedHealthCache,
  createHealthStatusCache,
} from "./healthCache";

const connected: ConnectionStatus = {
  providerId: "lmstudio",
  providerName: "LM Studio",
  state: "connected",
  detail: "200",
};

describe("provider health cache", () => {
  it("reuses a fresh provider probe result within ttl", async () => {
    const now = vi.fn().mockReturnValue(1000);
    const cache = createHealthStatusCache({ now, ttlMs: 5000 });
    const probe = vi.fn(async () => connected);

    await expect(cache.get("lmstudio", probe)).resolves.toEqual(connected);
    await expect(cache.get("lmstudio", probe)).resolves.toEqual(connected);

    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("probes again after ttl expires", async () => {
    const now = vi.fn().mockReturnValueOnce(1000).mockReturnValueOnce(7001);
    const cache = createHealthStatusCache({ now, ttlMs: 5000 });
    const probe = vi.fn(async () => connected);

    await cache.get("lmstudio", probe);
    await cache.get("lmstudio", probe);

    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("returns a stale status immediately while refreshing an expired entry", async () => {
    let now = 1000;
    const cache = createHealthStatusCache({ now: () => now, ttlMs: 5000 });
    const refreshed: ConnectionStatus = {
      providerId: "lmstudio",
      providerName: "LM Studio",
      state: "disconnected",
      detail: "timeout",
    };
    let resolveRefresh: (status: ConnectionStatus) => void = () => undefined;
    const probe = vi
      .fn()
      .mockResolvedValueOnce(connected)
      .mockImplementationOnce(
        () =>
          new Promise<ConnectionStatus>((resolve) => {
            resolveRefresh = resolve;
          }),
      );

    await expect(cache.get("lmstudio", probe)).resolves.toEqual(connected);

    now = 7001;
    await expect(cache.get("lmstudio", probe)).resolves.toEqual(connected);
    expect(probe).toHaveBeenCalledTimes(2);

    resolveRefresh(refreshed);
    await vi.waitFor(() => expect(cache.peek("lmstudio")).toEqual(refreshed));
  });

  it("can return a fallback immediately while the first probe runs in the background", async () => {
    const cache = createHealthStatusCache({ ttlMs: 5000 });
    const fallback: ConnectionStatus = {
      providerId: "lmstudio",
      providerName: "LM Studio",
      state: "unknown",
      detail: "checking",
    };
    let resolveRefresh: (status: ConnectionStatus) => void = () => undefined;
    const probe = vi.fn(
      () =>
        new Promise<ConnectionStatus>((resolve) => {
          resolveRefresh = resolve;
        }),
    );

    expect(cache.getStaleWhileRefresh("lmstudio", fallback, probe)).toEqual(fallback);
    expect(probe).toHaveBeenCalledTimes(1);

    resolveRefresh(connected);
    await vi.waitFor(() => expect(cache.peek("lmstudio")).toEqual(connected));
  });
});

describe("shared health probe uses the outbound policy fetch", () => {
  afterEach(() => {
    clearSharedHealthCache();
    vi.unstubAllGlobals();
    policyFetch.mockReset();
  });

  it("probes through providerPolicyFetch, never the global fetch", async () => {
    const def = BUILTIN_PROVIDERS.find((provider) => provider.id === "lmstudio");
    if (!def) throw new Error("lmstudio provider missing");
    const config = {
      providerId: "lmstudio",
      enabled: true,
      inputValues: { baseUrl: "http://192.168.1.20:1234/v1" },
      enabledModels: [],
    } as unknown as ProviderConfig;
    const globalFetch = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", globalFetch);
    policyFetch.mockResolvedValue(new Response("{}", { status: 200 }));

    cachedConnectionSnapshot(def, config);
    await vi.waitFor(() => expect(policyFetch).toHaveBeenCalled());

    expect(globalFetch).not.toHaveBeenCalled();
  });
});
