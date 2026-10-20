import { mkdtempSync, rmSync } from "node:fs";
/** TU01 U09/U10：真实私人生成 worker 与存储 owner，只替换外部厂商，Comfy 使用隔离 loopback HTTP fixture。 */
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  comfyApiFiles,
  createDb,
  generationAttempts,
  generationRequestOutputs,
  generationRequests,
  mediaAssetVersions,
  providerConfigs,
  runMigrations,
  users,
} from "@muvka/db";
import {
  COMFYUI_LOCAL_GENERATION_PROFILES,
  COMFYUI_LOCAL_WORKFLOW_IDS,
  MINIMAX_GENERATION_PROFILES,
} from "@muvka/providers";
import { TaskCenter } from "@muvka/tasks";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCreationThread } from "./dataObjects/creationThreadCommands";
import { createGenerationRequest } from "./dataObjects/generationRequestCommands";
import { creationGenerationTaskInput } from "./taskSubmission";
import { runCreationGeneration } from "./workers";

const migrations = fileURLToPath(new URL("../../../../../packages/db/drizzle", import.meta.url));
const bytes = new Uint8Array([1, 2, 3, 4]);

function fixture(providerId: "comfyui" | "hailuo-minimax", baseUrl: string, videoCount = 1) {
  const db = createDb(":memory:");
  runMigrations(db, migrations);
  db.insert(users)
    .values({ id: "private-owner", name: "Owner", passwordHash: "fixture", createdAt: 1 })
    .run();
  db.insert(providerConfigs)
    .values({
      id: "private-provider",
      providerId,
      enabled: true,
      inputValues: { baseUrl, apiKey: "fixture" },
    })
    .run();
  if (providerId === "comfyui") {
    db.insert(comfyApiFiles)
      .values({
        // 20261006：auto 视频配方解析到 studio t2v（configA 已转 legacy），夹具钉同一行。
        id: COMFYUI_LOCAL_WORKFLOW_IDS.studioVideoT2v,
        name: "local-fixture",
        kind: "video",
        status: "ready",
        json: JSON.stringify({
          "1": { class_type: "CLIPTextEncode", inputs: { text: "prompt" } },
          "2": { class_type: "SaveVideo", inputs: { video: ["1", 0] } },
        }),
        createdAt: 1,
      })
      .run();
  }
  const thread = createCreationThread(db, {
    userId: "private-owner",
    selection: { kind: "private" },
  });
  if (!thread.ok) throw new Error("thread fixture failed");
  const request = createGenerationRequest(db, {
    userId: "private-owner",
    threadId: thread.value.id,
    clientRequestId: "private-receipt-intent",
    recipe: {
      modality: "video",
      mode: "text",
      prompt: { text: "Clouds" },
      inputs: [],
      output: {
        video: {
          durationSec: 8,
          aspect: "16:9",
          resolution: "768P",
          frameRatePolicy: "provider_native",
          audioIntent: "native",
          format: "mp4",
          ...(videoCount > 1 ? { count: videoCount } : {}),
        },
      },
      controls: { promptEnhancement: false },
      selection: { policy: "auto" },
    },
    capabilityProfiles:
      providerId === "comfyui" ? COMFYUI_LOCAL_GENERATION_PROFILES : MINIMAX_GENERATION_PROFILES,
    availability: [{ providerId, state: "connected" }],
  });
  if (!request.ok) throw new Error(JSON.stringify(request));
  const center = new TaskCenter(db, {});
  const task = center.create(
    creationGenerationTaskInput(
      { id: thread.value.scopeId, kind: "private", projectId: null },
      request,
    ),
  );
  return {
    db,
    task,
    request,
    attempt: () =>
      db
        .select()
        .from(generationAttempts)
        .where(eq(generationAttempts.id, request.attemptId))
        .get(),
    output: () =>
      db
        .select()
        .from(generationRequestOutputs)
        .where(eq(generationRequestOutputs.attemptId, request.attemptId))
        .get(),
  };
}

describe("私人生成验收补证 TU01", () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "private-audit-receipt-"));
    vi.stubEnv("MUVKA_DATA_DIR", dataDir);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("U09 默认八分钟超时保存回执，新执行只恢复原任务查询", async () => {
    const f = fixture("hailuo-minimax", "https://private-vendor.test");
    const started = 1_700_000_000_000;
    let now = started;
    let ready = false;
    let submits = 0;
    const polls: string[] = [];
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (init?.method === "POST" && url.endsWith("/v2/video_generation")) {
        submits += 1;
        // 官方 v2 契约：成功响应只带 task_id，没有 base_resp。
        return Response.json({ task_id: "private-remote-receipt" });
      }
      if (url.includes("/v2/query/video_generation/private-remote-receipt")) {
        polls.push(url);
        return Response.json(
          ready
            ? {
                status: "Success",
                task: { content: { url: "https://private-media.test/result.mp4" } },
              }
            : { status: "Processing" },
        );
      }
      if (url === "https://private-media.test/result.mp4")
        return new Response(bytes, { headers: { "content-type": "video/mp4" } });
      throw new Error(`Unexpected fixture URL: ${url}`);
    };
    vi.stubGlobal("fetch", fetchImpl);
    try {
      await expect(
        runCreationGeneration(f.db, f.task, undefined, {
          fetchImpl,
          sleep: async (ms) => {
            now += ms;
          },
        }),
      ).rejects.toThrow("creation_poll_timeout");
      expect(now - started).toBe(8 * 60_000);
      expect(f.attempt()).toMatchObject({
        state: "polling",
        remoteJobId: "private-remote-receipt",
      });
      // 20261004 生成数量：厂商路径也在提交前认领槽位（claim = 提交边界），所以等待中的
      // 槽位停在 materializing 而不是 placeholder；仍未交付、也绝未重新提交。
      expect(f.output()?.state).toBe("materializing");
      const previousPolls = polls.length;
      ready = true;
      await runCreationGeneration(f.db, f.task, new AbortController().signal, {
        fetchImpl,
        sleep: async () => {},
      });
      expect(submits).toBe(1);
      expect(polls.length - previousPolls).toBe(1);
      expect(new Set(polls).size).toBe(1);
      expect(f.attempt()).toMatchObject({
        state: "succeeded",
        remoteJobId: "private-remote-receipt",
      });
      expect(f.output()?.state).toBe("ready");
    } finally {
      f.db.$client.close();
    }
  });

  // docs/fixlog/2026-10-20-queue-without-timeout.md
  it("regression: 私人视频排队超过预算仍交付，沿用原回执且不重提（2026-10-20）", async () => {
    const f = fixture("hailuo-minimax", "https://private-vendor.test");
    let clock = 1_700_000_000_000;
    let polls = 0;
    let submits = 0;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (init?.method === "POST") {
        submits++;
        return Response.json({ task_id: "queue-receipt" });
      }
      if (url.includes("/v2/query/video_generation/queue-receipt")) {
        polls++;
        return Response.json(
          polls <= 3
            ? { status: "queued" }
            : polls === 4
              ? { status: "Processing" }
              : {
                  status: "Success",
                  task: { content: { url: "https://private-media.test/result.mp4" } },
                },
        );
      }
      if (url === "https://private-media.test/result.mp4")
        return new Response(bytes, { headers: { "content-type": "video/mp4" } });
      throw new Error("unexpected URL");
    };
    vi.stubGlobal("fetch", fetchImpl);
    try {
      await runCreationGeneration(f.db, f.task, undefined, {
        fetchImpl,
        pollBudgetMs: 100,
        sleep: async () => {
          clock += 80;
        },
      });
      expect(submits).toBe(1);
      expect(polls).toBe(5);
      expect(f.attempt()).toMatchObject({ state: "succeeded", remoteJobId: "queue-receipt" });
      expect(f.output()?.state).toBe("ready");
    } finally {
      f.db.$client.close();
    }
  });

  it("U12 生成数量>1：同一尝试顺序派发多个厂商作业并逐槽位交付", async () => {
    const f = fixture("hailuo-minimax", "https://private-vendor.test", 2);
    // 提交时即按 count 建 2 个输出槽位（与图片张数同一条占位行路径）。
    const slots = () =>
      f.db
        .select()
        .from(generationRequestOutputs)
        .where(eq(generationRequestOutputs.attemptId, f.request.attemptId))
        .all();
    expect(slots().length).toBe(2);
    const submits: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (init?.method === "POST" && url.endsWith("/v2/video_generation")) {
        // 每个槽位一个独立远端作业：顺序提交，拿到各自的 task_id。
        const taskId = `multi-remote-${submits.length + 1}`;
        submits.push(taskId);
        return Response.json({ task_id: taskId });
      }
      const query = /\/v2\/query\/video_generation\/(.+)$/.exec(url);
      if (query) {
        const taskId = query[1] ?? "";
        return Response.json({
          status: "Success",
          task: {
            content: { url: `https://private-media.test/${taskId}.mp4` },
          },
        });
      }
      // 存储层按内容 hash 去重：两条产物必须字节不同，才会物化成两个媒体版本。
      const payload = url.endsWith("multi-remote-1.mp4") ? [1, 2, 3, 4] : [5, 6, 7, 8];
      if (url.endsWith(".mp4"))
        return new Response(new Uint8Array(payload), {
          headers: { "content-type": "video/mp4" },
        });
      throw new Error(`Unexpected fixture URL: ${url}`);
    };
    vi.stubGlobal("fetch", fetchImpl);
    try {
      await runCreationGeneration(f.db, f.task, new AbortController().signal, {
        fetchImpl,
        sleep: async () => {},
      });
      // 两条视频 = 两次独立提交；先交付槽位 0 再派发槽位 1（顺序派发）。
      expect(submits).toEqual(["multi-remote-1", "multi-remote-2"]);
      const ordered = slots().sort((a, b) => a.ordinal - b.ordinal);
      expect(ordered.map((slot) => slot.state)).toEqual(["ready", "ready"]);
      // 每个槽位有自己的不可变媒体版本（两条独立产物，不是同一版本复用）。
      expect(new Set(ordered.map((slot) => slot.mediaVersionId)).size).toBe(2);
      expect(f.attempt()).toMatchObject({ state: "succeeded" });
      expect(
        f.db
          .select()
          .from(generationRequests)
          .where(eq(generationRequests.id, f.request.requestId))
          .get()?.state,
      ).toBe("succeeded");
    } finally {
      f.db.$client.close();
    }
  });

  it("U10 私人Comfy可信本地源经真实策略下载并物化owner媒体", async () => {
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(request.url ?? "");
      request.resume();
      response.setHeader("content-type", "application/json");
      if (request.url === "/prompt") response.end(JSON.stringify({ prompt_id: "local-receipt" }));
      else if (request.url === "/history/local-receipt")
        response.end(
          JSON.stringify({
            "local-receipt": {
              status: { status_str: "success" },
              outputs: {
                "2": { videos: [{ filename: "private.mp4", subfolder: "", type: "output" }] },
              },
            },
          }),
        );
      else if (request.url?.startsWith("/view?")) {
        response.setHeader("content-type", "video/mp4");
        response.end(bytes);
      } else {
        response.statusCode = 404;
        response.end("{}");
      }
    });
    // H3 模型契约把配置 host 与固定 8191 端口拼接；先独占绑定，失败即停止，绝不联系已有服务。
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(8191, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture server missing");
    const f = fixture("comfyui", `http://127.0.0.1:${address.port}`);
    try {
      await runCreationGeneration(f.db, f.task).catch((error) => {
        throw new Error(
          `${String(error)}: ${f.output()?.errorReason}; fixture requests=${requests.join(",")}`,
        );
      });
      expect(requests.filter((url) => url === "/prompt")).toHaveLength(1);
      expect(requests.filter((url) => url.startsWith("/view?"))).toHaveLength(1);
      expect(f.output()?.state).toBe("ready");
      const version = f.db
        .select()
        .from(mediaAssetVersions)
        .where(eq(mediaAssetVersions.id, f.output()?.mediaVersionId ?? ""))
        .get();
      expect(version).toMatchObject({
        ownerUserId: "private-owner",
        byteLength: bytes.byteLength,
        mediaKind: "video",
      });
      expect(
        f.db
          .select()
          .from(generationRequests)
          .where(eq(generationRequests.id, f.request.requestId))
          .get()?.state,
      ).toBe("succeeded");
    } finally {
      f.db.$client.close();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});
