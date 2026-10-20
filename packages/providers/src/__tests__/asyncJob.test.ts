import type { ProviderConfig } from "@muvka/shared";
import { describe, expect, it, vi } from "vitest";
import type { AsyncJobTransport } from "../asyncJob.js";
import {
  AsyncJobPendingError,
  AsyncJobSubmissionUnknownError,
  createAsyncJobTransport,
  resumeAsyncJobTransport,
  runAsyncJobTransport,
  submitAsyncJobTransport,
} from "../asyncJob.js";
import { BUILTIN_PROVIDERS } from "../builtin.js";

const genericDef = BUILTIN_PROVIDERS.find((def) => def.id === "generic-video")!;
const genericConfig: ProviderConfig = {
  providerId: genericDef.id,
  enabled: true,
  inputValues: { baseUrl: "https://video.test", apiKey: "fixture-key" },
  enabledModels: [],
};

describe("runAsyncJobTransport", () => {
  // docs/fixlog/2026-09-30-audit-media-poll.md
  it("regression: HTTP submit 503 的 run 与 submit 均保留未知受理且不轮询（2026-09-30）", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("gateway", { status: 503 }));
    const transport = createAsyncJobTransport(genericDef, genericConfig, fetchImpl);
    await expect(
      runAsyncJobTransport(transport, {}, { requestKey: "same-intent" }),
    ).rejects.toBeInstanceOf(AsyncJobSubmissionUnknownError);
    await expect(
      submitAsyncJobTransport(transport, {}, { requestKey: "same-intent" }),
    ).resolves.toMatchObject({ state: "submission_unknown" });
    expect(fetchImpl.mock.calls.every(([, init]) => init?.method === "POST")).toBe(true);
  });

  it.each([503, 429, "network"])(
    "regression: 查询 %s 后查询同一回执成功且只提交一次（2026-09-30）",
    async (failure) => {
      const calls: string[] = [];
      let polls = 0;
      const fetchImpl: typeof fetch = async (input, init) => {
        calls.push(`${init?.method ?? "GET"} ${input}`);
        if (init?.method === "POST") return Response.json({ id: "receipt-1" });
        if (++polls <= 2) {
          if (failure === "network") throw new TypeError("network disconnected");
          return new Response("temporarily unavailable", { status: failure });
        }
        return Response.json({ status: "succeeded", url: "https://cdn.test/result.mp4" });
      };
      const sleep = vi.fn(async () => undefined);
      await expect(
        runAsyncJobTransport(
          createAsyncJobTransport(genericDef, genericConfig, fetchImpl),
          {},
          { sleep, pollIntervalMs: 1, pollTimeoutMs: 100 },
        ),
      ).resolves.toBe("https://cdn.test/result.mp4");
      expect(calls.filter((call) => call.startsWith("POST"))).toHaveLength(1);
      expect(calls.filter((call) => call.startsWith("GET"))).toEqual(
        Array(3).fill("GET https://video.test/v1/videos/tasks/receipt-1"),
      );
      expect(sleep).toHaveBeenCalledTimes(3);
    },
  );

  it("HTTP 400 明确未受理，2xx 业务 failed 才是真实生成终态", async () => {
    const rejected = createAsyncJobTransport(
      genericDef,
      genericConfig,
      async () => new Response("invalid", { status: 400 }),
    );
    await expect(runAsyncJobTransport(rejected, {})).rejects.toMatchObject({ httpStatus: 400 });
    const calls: string[] = [];
    const failed = createAsyncJobTransport(genericDef, genericConfig, async (_input, init) => {
      calls.push(init?.method ?? "GET");
      return Response.json(
        init?.method === "POST"
          ? { id: "failed-1" }
          : { status: "failed", error: "business failure" },
      );
    });
    await expect(
      runAsyncJobTransport(failed, {}, { sleep: async () => undefined }),
    ).rejects.toThrow("business failure");
    expect(calls).toEqual(["POST", "GET"]);
  });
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

  it("受理后等待预算耗尽保留回执，重启仅恢复查询", async () => {
    let submits = 0;
    let savedId = "";
    const transport: AsyncJobTransport = {
      async submit() {
        submits++;
        return { jobId: "timeout-receipt" };
      },
      async poll() {
        return { state: "succeeded", resultUrl: "https://cdn.test/recovered.mp4" };
      },
    };
    await expect(
      runAsyncJobTransport(
        transport,
        {},
        {
          pollTimeoutMs: 0,
          onSubmitted: (id) => {
            savedId = id;
          },
        },
      ),
    ).rejects.toMatchObject({
      name: AsyncJobPendingError.name,
      jobId: "timeout-receipt",
      retry: { retry: false },
    });
    await expect(
      resumeAsyncJobTransport(transport, savedId, { sleep: async () => undefined }),
    ).resolves.toBe("https://cdn.test/recovered.mp4");
    expect(submits).toBe(1);
  });

  it("已受理但观察者落回执失败也携带远端身份并禁止普通重试", async () => {
    const poll = vi.fn(async () => ({ state: "running" as const }));
    await expect(
      runAsyncJobTransport(
        { submit: async () => ({ jobId: "observer-receipt" }), poll },
        {},
        {
          onSubmitted: () => {
            throw new Error("fixture write failure");
          },
        },
      ),
    ).rejects.toMatchObject({ jobId: "observer-receipt", retry: { retry: false } });
    expect(poll).not.toHaveBeenCalled();
  });
});

// 端点路径重复自愈（2026-10-08）：Base URL 粘成完整提交端点时，提交与轮询共用剥重后的
// 干净 base——只修提交不修轮询会让查询打到 …/v1/generations/v1/tasks/…。
describe("createAsyncJobTransport baseUrl self-heal", () => {
  it("keeps submit and poll on the cleaned base when the saved baseUrl ends with the submit path", async () => {
    const def = {
      ...genericDef,
      endpoints: {
        ...genericDef.endpoints,
        submitPath: "/v1/generations",
        pollPath: "/v1/tasks/{id}",
      },
    };
    const cfg: ProviderConfig = {
      ...genericConfig,
      inputValues: { baseUrl: "https://video.test/v1/generations", apiKey: "fixture-key" },
    };
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push(`${init?.method ?? "GET"} ${input}`);
      if (init?.method === "POST") return Response.json({ id: "receipt-1" });
      return Response.json({ status: "succeeded", url: "https://cdn.test/result.mp4" });
    };

    const transport = createAsyncJobTransport(def, cfg, fetchImpl);
    await expect(
      runAsyncJobTransport(
        transport,
        {},
        {
          sleep: async () => {},
          pollIntervalMs: 1,
          pollTimeoutMs: 100,
        },
      ),
    ).resolves.toBe("https://cdn.test/result.mp4");

    expect(calls).toContain("POST https://video.test/v1/generations");
    expect(calls).toContain("GET https://video.test/v1/tasks/receipt-1");
    expect(calls.some((call) => call.includes("/v1/generations/v1/"))).toBe(false);
  });
});

// docs/fixlog/2026-10-16-漫剧全流程故障修复.md
it("regression: HTTP 408 不能断言未受理，run与submit都保留未知（2026-10-16）", async () => {
  const calls: string[] = [];
  const transport = createAsyncJobTransport(genericDef, genericConfig, async (_input, init) => {
    calls.push(init?.method ?? "GET");
    return new Response("request timeout", { status: 408 });
  });
  await expect(runAsyncJobTransport(transport, {})).rejects.toBeInstanceOf(
    AsyncJobSubmissionUnknownError,
  );
  await expect(submitAsyncJobTransport(transport, {})).resolves.toMatchObject({
    state: "submission_unknown",
  });
  expect(calls).toEqual(["POST", "POST"]);
});

// docs/fixlog/2026-10-20-queue-without-timeout.md
describe("排队不占执行预算", () => {
  it.each(["queued", "pending", "waiting"])(
    "regression: %s 超过执行预算仍等待，恢复执行后成功且只提交一次（2026-10-20）",
    async (queueState) => {
      let clock = 0;
      const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
      const states = [queueState, queueState, queueState, "running", "succeeded"];
      const fetchImpl = vi.fn<typeof fetch>(async (_url, init) =>
        init?.method === "POST"
          ? Response.json({ id: "queued-job" })
          : Response.json({ status: states.shift(), url: "https://cdn.test/queued.mp4" }),
      );
      try {
        await expect(
          runAsyncJobTransport(
            createAsyncJobTransport(genericDef, genericConfig, fetchImpl),
            {},
            {
              pollTimeoutMs: 100,
              sleep: async () => {
                clock += 80;
              },
            },
          ),
        ).resolves.toBe("https://cdn.test/queued.mp4");
        expect(fetchImpl.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
        expect(states).toHaveLength(0);
      } finally {
        now.mockRestore();
      }
    },
  );

  it("执行一直无结果仍超时并保留远端回执", async () => {
    let clock = 0;
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      await expect(
        resumeAsyncJobTransport(
          { submit: async () => ({ jobId: "unused" }), poll: async () => ({ state: "running" }) },
          "running-job",
          {
            pollTimeoutMs: 100,
            sleep: async () => {
              clock += 60;
            },
          },
        ),
      ).rejects.toMatchObject({ code: "remote_result_pending", jobId: "running-job" });
    } finally {
      now.mockRestore();
    }
  });

  it("排队可取消且不再次提交", async () => {
    const controller = new AbortController();
    const submit = vi.fn(async () => ({ jobId: "cancel-job" }));
    const poll = vi.fn(async () => ({ state: "running" as const }));
    await expect(
      runAsyncJobTransport(
        { submit, poll },
        {},
        {
          signal: controller.signal,
          sleep: async () => {
            controller.abort();
          },
        },
      ),
    ).rejects.toMatchObject({ jobId: "cancel-job", retry: { retry: false } });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(poll).not.toHaveBeenCalled();
  });
});
