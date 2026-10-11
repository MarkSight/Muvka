import { describe, expect, it, vi } from "vitest";
import { waitForComfyReachable } from "./comfyReachability";

/** 按调用顺序依次返回响应 / 抛错的假 fetch；记录每次请求的 URL。 */
function scriptedFetch(script: Array<number | "refused">) {
  const urls: string[] = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request) => {
    urls.push(String(url));
    const step = script[Math.min(urls.length - 1, script.length - 1)];
    if (step === "refused") throw new TypeError("fetch failed");
    return new Response("{}", { status: step });
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, urls };
}

describe("waitForComfyReachable（D-212 重提前的可达性预检与退避）", () => {
  it("一次就可达：不等待", async () => {
    const { fetchImpl, urls } = scriptedFetch([200]);
    const sleep = vi.fn(async () => {});
    const result = await waitForComfyReachable("http://gw:8191/", { fetchImpl, sleep });
    expect(result).toMatchObject({ reachable: true, attempts: 1, waitedMs: 0 });
    expect(urls).toEqual(["http://gw:8191/system_stats"]);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("前两次不可达第三次可达：等待序列 15 s / 30 s", async () => {
    const { fetchImpl } = scriptedFetch(["refused", "refused", 200]);
    const waits: number[] = [];
    const result = await waitForComfyReachable("http://gw:8191", {
      fetchImpl,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(waits).toEqual([15_000, 30_000]);
    expect(result).toMatchObject({ reachable: true, attempts: 3, waitedMs: 45_000 });
  });

  it("一直不可达：15 / 30 / 60 s 之后放弃，总等待不超过 3 分钟", async () => {
    const { fetchImpl } = scriptedFetch(["refused"]);
    const waits: number[] = [];
    const result = await waitForComfyReachable("http://gw:8191", {
      fetchImpl,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(waits).toEqual([15_000, 30_000, 60_000]);
    expect(result.reachable).toBe(false);
    expect(result.waitedMs).toBeLessThanOrEqual(180_000);
  });

  it("system_stats 404 时退到 GET /queue 判可达", async () => {
    const { fetchImpl, urls } = scriptedFetch([404, 200]);
    const result = await waitForComfyReachable("http://gw:8191", {
      fetchImpl,
      sleep: async () => {},
    });
    expect(result.reachable).toBe(true);
    expect(urls).toEqual(["http://gw:8191/system_stats", "http://gw:8191/queue"]);
  });

  it("网关 502 不算可达", async () => {
    const { fetchImpl } = scriptedFetch([502]);
    const result = await waitForComfyReachable("http://gw:8191", {
      fetchImpl,
      sleep: async () => {},
      delaysMs: [1],
    });
    expect(result.reachable).toBe(false);
  });

  it("只发 GET，绝不 POST", async () => {
    const calls: Array<RequestInit | undefined> = [];
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      calls.push(init);
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    await waitForComfyReachable("http://gw:8191", { fetchImpl, sleep: async () => {} });
    for (const init of calls) expect(init?.method ?? "GET").toBe("GET");
  });

  it("预检期间取消：立即抛 cancelled，不再继续探测", async () => {
    const controller = new AbortController();
    const { fetchImpl } = scriptedFetch(["refused"]);
    const sleep = vi.fn(async () => {
      controller.abort();
    });
    await expect(
      waitForComfyReachable("http://gw:8191", { fetchImpl, sleep, signal: controller.signal }),
    ).rejects.toThrow("cancelled");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
