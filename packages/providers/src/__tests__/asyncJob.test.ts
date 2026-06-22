import { describe, expect, it } from "vitest";
import type { AsyncJobTransport } from "../asyncJob.js";
import { runAsyncJobTransport } from "../asyncJob.js";

describe("runAsyncJobTransport", () => {
  it("regression: reports API submission before remote polling timeout starts (2026-06-22)", async () => {
    const events: string[] = [];
    const transport: AsyncJobTransport = {
      async submit() {
        events.push("submit");
        return { jobId: "job-1" };
      },
      async poll(jobId) {
        events.push(`poll:${jobId}`);
        return { state: "succeeded", resultUrl: "https://cdn.test/result.png" };
      },
    };

    await expect(
      runAsyncJobTransport(
        transport,
        { prompt: "hero" },
        {
          pollIntervalMs: 1,
          pollTimeoutMs: 100,
          sleep: async () => {
            events.push("sleep");
          },
          onSubmitted: (jobId) => events.push(`submitted:${jobId}`),
        },
      ),
    ).resolves.toBe("https://cdn.test/result.png");

    expect(events).toEqual(["submit", "submitted:job-1", "sleep", "poll:job-1"]);
  });
});
