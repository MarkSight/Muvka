import { afterEach, describe, expect, it, vi } from "vitest";
import { localEndpointLease } from "./schedulerPolicy";

// docs/fixlog/2026-10-20-queue-without-timeout.md
afterEach(() => {
  vi.useRealTimers();
});

describe("本地端点排队", () => {
  it("regression: 等待超过15分钟仍排队，释放后才执行（2026-10-20）", async () => {
    const initialTime = Date.now();
    vi.useFakeTimers();
    const release = await localEndpointLease.acquire("comfyui", { switchWaitMs: 0 });
    const operation = vi.fn(async () => "ok");
    const result = localEndpointLease.run("lmstudio", operation, { switchWaitMs: 0 });
    let failure: unknown;
    result.catch((error) => {
      failure = error;
    });
    try {
      await vi.advanceTimersByTimeAsync(16 * 60_000);
      expect(failure).toBeUndefined();
      expect(operation).not.toHaveBeenCalled();
    } finally {
      vi.setSystemTime(initialTime);
      release();
    }
    await expect(result).resolves.toBe("ok");
    expect(operation).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("regression: 排队取消立即退出且永不执行操作（2026-10-20）", async () => {
    const release = await localEndpointLease.acquire("comfyui", { switchWaitMs: 0 });
    const controller = new AbortController();
    const operation = vi.fn(async () => "unexpected");
    const result = localEndpointLease.run("lmstudio", operation, {
      switchWaitMs: 0,
      signal: controller.signal,
    });
    const assertion = expect(result).rejects.toThrow("cancelled");
    controller.abort();
    try {
      await assertion;
    } finally {
      release();
    }
    expect(operation).not.toHaveBeenCalled();
  });

  it("已取消的请求即使端点空闲也不能执行", async () => {
    const controller = new AbortController();
    controller.abort();
    const operation = vi.fn();
    await expect(
      localEndpointLease.run("comfyui", operation, { switchWaitMs: 0, signal: controller.signal }),
    ).rejects.toThrow("cancelled");
    expect(operation).not.toHaveBeenCalled();
  });
});
