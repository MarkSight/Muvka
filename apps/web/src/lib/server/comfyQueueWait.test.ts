import { GenerationIntentSchema } from "@muvka/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// docs/fixlog/2026-10-20-queue-without-timeout.md
const graph = JSON.stringify({
  "14": { class_type: "CLIPTextEncode", inputs: { text: "test", clip: ["8", 0] } },
  "110": { class_type: "SaveImage", inputs: { images: ["72", 0] } },
});
const intent = GenerationIntentSchema.parse({ modality: "image", content: { text: "test" } });
beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.stubEnv("MUVKA_COMFY_POLL_TIMEOUT_MS", "5000");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("ComfyUI 排队等待", () => {
  it("regression: 远端排队超过生成预算仍等待，开始执行后成功且不重提（2026-10-20）", async () => {
    let polls = 0;
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/prompt")) return Response.json({ prompt_id: "queue-job" });
      if (url.endsWith("/history/queue-job")) {
        polls++;
        return Response.json(
          polls < 8
            ? {}
            : {
                "queue-job": {
                  status: { status_str: "success" },
                  outputs: {
                    "110": { images: [{ filename: "out.png", subfolder: "", type: "output" }] },
                  },
                },
              },
        );
      }
      if (url.endsWith("/queue"))
        return Response.json({
          queue_pending: polls <= 6 ? [[1, "queue-job", {}, {}, []]] : [],
          queue_running: polls === 7 ? [[1, "queue-job", {}, {}, []]] : [],
        });
      throw new Error("unexpected URL");
    });
    vi.stubGlobal("fetch", fetchImpl);
    const { runComfyJob } = await import("./comfyClient");
    const result = runComfyJob("http://workflow.test", graph, intent);
    const assertion = expect(result).resolves.toContain("out.png");
    await vi.runAllTimersAsync();
    await assertion;
    expect(fetchImpl.mock.calls.filter(([url]) => String(url).endsWith("/prompt"))).toHaveLength(1);
  });

  it.each(["other-job", "unavailable", "malformed"])(
    "%s 不能冒充当前作业排队而延长预算",
    async (fixture) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request) => {
          const url = String(input);
          if (url.endsWith("/prompt")) return Response.json({ prompt_id: "queue-job" });
          if (url.endsWith("/history/queue-job")) return Response.json({});
          if (url.endsWith("/queue"))
            return fixture === "unavailable"
              ? new Response(null, { status: 503 })
              : Response.json(
                  fixture === "malformed" ? null : { queue_pending: [[1, "other-job"]] },
                );
          throw new Error("unexpected URL");
        }),
      );
      const { runComfyJob } = await import("./comfyClient");
      const assertion = expect(
        runComfyJob("http://workflow.test", graph, intent),
      ).rejects.toMatchObject({ code: "remote_result_pending", jobId: "queue-job" });
      await vi.runAllTimersAsync();
      await assertion;
    },
  );
});
