import { afterEach, describe, expect, it, vi } from "vitest";
import { clearScheduledMaintenance, scheduleMaintenance } from "./routeMaintenance";

describe("route maintenance scheduler", () => {
  afterEach(() => {
    vi.useRealTimers();
    clearScheduledMaintenance();
  });

  it("runs maintenance asynchronously and suppresses duplicate schedules while pending", async () => {
    vi.useFakeTimers();
    const step = vi.fn();

    scheduleMaintenance("assets:reconcile:prj_1", step, { delayMs: 10, ttlMs: 1000 });
    scheduleMaintenance("assets:reconcile:prj_1", step, { delayMs: 10, ttlMs: 1000 });

    expect(step).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10);

    expect(step).toHaveBeenCalledTimes(1);
  });

  it("runs again after ttl expires", async () => {
    vi.useFakeTimers();
    const step = vi.fn();

    scheduleMaintenance("media-candidate-backfill", step, { delayMs: 10, ttlMs: 100 });
    await vi.advanceTimersByTimeAsync(10);
    scheduleMaintenance("media-candidate-backfill", step, { delayMs: 10, ttlMs: 100 });
    await vi.advanceTimersByTimeAsync(100);
    scheduleMaintenance("media-candidate-backfill", step, { delayMs: 10, ttlMs: 100 });
    await vi.advanceTimersByTimeAsync(10);

    expect(step).toHaveBeenCalledTimes(2);
  });
});
