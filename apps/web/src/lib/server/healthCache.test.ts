import type { ConnectionStatus } from "@markartland/providers";
import { describe, expect, it, vi } from "vitest";
import { createHealthStatusCache } from "./healthCache";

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
