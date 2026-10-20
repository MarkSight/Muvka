import type { ProviderConfig } from "@muvka/shared";
import { describe, expect, it, vi } from "vitest";
import { BUILTIN_PROVIDERS } from "../builtin.js";
import {
  type VendorVideoTransport,
  pollVendorVideoJob,
  runVendorVideoJob,
} from "../vendorVideo.js";

// docs/fixlog/2026-10-20-queue-without-timeout.md
const cases: Array<[VendorVideoTransport, string, string]> = [
  ["seedance_ark", "queued", "m"],
  ["minimax_video", "queueing", "m"],
  ["minimax_video", "queued", "MiniMax-H3"],
  ["vidu_video", "queueing", "m"],
  ["dashscope_video", "PENDING", "m"],
  ["kling_video", "submitted", "kling-3.0"],
];

describe("视频厂商排队", () => {
  it.each(cases)(
    "regression: %s 的 %s 超过执行预算仍可完成（2026-10-20）",
    async (transport, queuedState, modelName) => {
      const def = BUILTIN_PROVIDERS.find((item) => item.transport === transport)!;
      const config: ProviderConfig = {
        providerId: def.id,
        enabled: true,
        inputValues: { apiKey: "fixture", baseUrl: "https://queue.test" },
        enabledModels: [],
      };
      let clock = 0;
      let polls = 0;
      const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
      const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
        if (init?.method === "POST")
          return Response.json({
            id: "queue-job",
            task_id: "queue-job",
            output: { task_id: "queue-job" },
            data: { id: "queue-job" },
            base_resp: { status_code: 0 },
          });
        if (String(input).includes("/files/retrieve"))
          return Response.json({ file: { download_url: "https://cdn.test/result.mp4" } });
        polls++;
        const success = polls >= 5;
        const status = success
          ? transport === "vidu_video"
            ? "success"
            : "succeeded"
          : polls <= 3
            ? queuedState
            : "processing";
        return Response.json({
          status,
          state: status,
          task: { status, content: { url: "https://cdn.test/result.mp4" } },
          content: { video_url: "https://cdn.test/result.mp4" },
          output: {
            task_status: success ? "SUCCEEDED" : polls <= 3 ? queuedState : "RUNNING",
            video_url: "https://cdn.test/result.mp4",
          },
          creations: [{ url: "https://cdn.test/result.mp4" }],
          file_id: "file",
          data: [{ status, outputs: [{ type: "video", url: "https://cdn.test/result.mp4" }] }],
        });
      });
      try {
        await expect(
          pollVendorVideoJob(transport, def, config, "queue-job", { fetchImpl, modelName }),
        ).resolves.toMatchObject({ state: "running", queued: true });
        polls = 0;
        await expect(
          runVendorVideoJob(
            transport,
            def,
            config,
            { modelName, prompt: "test", durationSec: 6, resolution: "720p", aspect: "16:9" },
            {
              fetchImpl,
              pollTimeoutMs: 100,
              pollIntervalMs: 1,
              sleep: async () => {
                clock += 80;
              },
            },
          ),
        ).resolves.toBe("https://cdn.test/result.mp4");
        expect(fetchImpl.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
      } finally {
        now.mockRestore();
      }
    },
  );
});
