import { describe, expect, it, vi } from "vitest";
import { createWarmupController } from "./warmup";

describe("warmup controller", () => {
  it("runs a named step once and records timing", async () => {
    const now = vi.fn().mockReturnValueOnce(100).mockReturnValueOnce(115);
    const step = vi.fn();
    const warmup = createWarmupController({ now });

    await warmup.runOnce("media-candidate-backfill", step);
    await warmup.runOnce("media-candidate-backfill", step);

    expect(step).toHaveBeenCalledTimes(1);
    expect(warmup.snapshot().steps).toEqual([
      {
        name: "media-candidate-backfill",
        status: "completed",
        durationMs: 15,
      },
    ]);
  });

  it("allows retry after a failed step", async () => {
    const warmup = createWarmupController({ now: vi.fn().mockReturnValue(1) });
    const step = vi.fn().mockImplementationOnce(() => {
      throw new Error("boom");
    });

    await expect(warmup.runOnce("repair", step)).rejects.toThrow("boom");
    await warmup.runOnce("repair", step);

    expect(step).toHaveBeenCalledTimes(2);
    expect(warmup.snapshot().steps.find((s) => s.name === "repair")?.status).toBe("completed");
  });
});
