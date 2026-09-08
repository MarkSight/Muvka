import { describe, expect, it } from "vitest";
import type { AsyncJobTransport } from "../asyncJob.js";
import {
  AsyncJobSubmissionUnknownError,
  resumeAsyncJobTransport,
  runAsyncJobTransport,
  submitAsyncJobTransport,
} from "../asyncJob.js";

describe("runAsyncJobTransport", () => {
  it("does not poll or invite a retry when a submitter returns an empty receipt", async () => {
    let polls = 0;
    const transport: AsyncJobTransport = {
      async submit() {
        return { jobId: "" };
      },
      async poll() {
        polls += 1;
        return { state: "running" };
      },
    };
    await expect(
      runAsyncJobTransport(transport, {}, { requestKey: "req-empty" }),
    ).rejects.toBeInstanceOf(AsyncJobSubmissionUnknownError);
    expect(polls).toBe(0);
  });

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

  it("keeps a known rejection distinct from an unknown network outcome", async () => {
    const rejected: AsyncJobTransport = {
      async submit() {
        throw new Error("Submit failed (400): invalid payload");
      },
      async poll() {
        return { state: "running" };
      },
    };
    await expect(submitAsyncJobTransport(rejected, {}, { requestKey: "r-400" })).resolves.toEqual({
      state: "failed",
      code: "provider_rejected",
      accepted: false,
      message: "Submit failed (400): invalid payload",
    });

    const unknown: AsyncJobTransport = {
      async submit() {
        throw new TypeError("fetch failed");
      },
      async poll() {
        return { state: "running" };
      },
    };
    await expect(
      submitAsyncJobTransport(unknown, {}, { requestKey: "r-unknown" }),
    ).resolves.toEqual(
      expect.objectContaining({ state: "submission_unknown", requestKey: "r-unknown" }),
    );
  });

  it("keeps an empty receipt and 5xx response recoverable, including observer failure", async () => {
    const emptyReceipt: AsyncJobTransport = {
      async submit() {
        return { jobId: "" };
      },
      async poll() {
        return { state: "running" };
      },
    };
    await expect(
      submitAsyncJobTransport(emptyReceipt, {}, { requestKey: "r-empty" }),
    ).resolves.toEqual(
      expect.objectContaining({ state: "submission_unknown", requestKey: "r-empty" }),
    );

    const gatewayFailure: AsyncJobTransport = {
      async submit() {
        throw new Error("Submit failed (503): gateway timeout");
      },
      async poll() {
        return { state: "running" };
      },
    };
    await expect(
      submitAsyncJobTransport(gatewayFailure, {}, { requestKey: "r-503" }),
    ).resolves.toEqual(
      expect.objectContaining({ state: "submission_unknown", requestKey: "r-503" }),
    );

    const accepted = await submitAsyncJobTransport(
      {
        async submit() {
          return { jobId: "job-observed" };
        },
        async poll() {
          return { state: "running" };
        },
      },
      {},
      {
        onSubmitted: () => {
          throw new Error("persistence observer failed");
        },
      },
    );
    expect(accepted).toEqual({ state: "accepted", jobId: "job-observed" });
  });

  it("resumes a known job without invoking submit", async () => {
    const calls: string[] = [];
    const transport: AsyncJobTransport = {
      async submit() {
        calls.push("submit");
        return { jobId: "new" };
      },
      async poll(jobId) {
        calls.push(`poll:${jobId}`);
        return { state: "succeeded", resultUrl: "https://cdn.test/recovered.mp4" };
      },
    };
    await expect(
      resumeAsyncJobTransport(transport, "saved-job", {
        pollIntervalMs: 1,
        pollTimeoutMs: 100,
        sleep: async () => undefined,
      }),
    ).resolves.toBe("https://cdn.test/recovered.mp4");
    expect(calls).toEqual(["poll:saved-job"]);
  });
});
