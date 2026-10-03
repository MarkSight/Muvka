/**
 * 旧视频 worker 的受理检查点回归；真实 worker/provider/计费与内存 SQLite，只替换 fetch。
 * 采用官方/个人连接 × 成员/管理员四种账务模式；媒体写入临时目录。
 * @see docs/fixlog/2026-09-30-audit-media-legacy.md
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDb,
  eq,
  projects,
  providerConfigs,
  runMigrations,
  users,
  videoCandidates,
  videoTracks,
} from "@markartland/db";
import { TaskCenter } from "@markartland/tasks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_COMMERCE_CONFIG, adjustAccount, saveCommerceConfig } from "./commerce";
import { encodeModelRef } from "./llm";
import { encodePerShotPromptDocument } from "./promoShotGeneration";
import { runVideoGeneration } from "./workers";

vi.mock("./ffmpeg", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ffmpeg")>()),
  runFfmpeg: vi.fn(async (args: string[]) => {
    const output = args.at(-1);
    if (!output?.startsWith(dataRoot)) throw new Error("unexpected fixture output");
    writeFileSync(output, Buffer.from("fixture composite"));
  }),
}));

let dataRoot: string;
let previousDataRoot: string | undefined;
const databases: ReturnType<typeof createDb>[] = [];
function fixture(personal: boolean, admin: boolean) {
  const db = createDb(":memory:");
  databases.push(db);
  runMigrations(db, join(__dirname, "../../../../../packages/db/drizzle"));
  db.insert(users)
    .values([
      {
        id: "user",
        name: "User",
        passwordHash: "fixture",
        role: admin ? "admin" : "member",
        createdAt: 1,
      },
      { id: "admin", name: "Admin", passwordHash: "fixture", role: "admin", createdAt: 1 },
    ])
    .run();
  db.insert(projects)
    .values({ id: "project", userId: "user", name: "Audit", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(providerConfigs)
    .values({
      id: "config",
      providerId: "generic-video",
      userId: personal ? "user" : null,
      enabled: true,
      inputValues: { baseUrl: "https://provider.test", apiKey: "fixture" },
      enabledModels: [],
    })
    .run();
  adjustAccount(db, "admin", {
    userId: "user",
    tier: "plus",
    targetBalance: 100,
    expiresAt: null,
    requestId: "grant-fixture",
    reason: "fixture",
  });
  saveCommerceConfig(db, {
    ...DEFAULT_COMMERCE_CONFIG,
    version: 2,
    tariffs: [
      {
        providerId: "generic-video",
        model: "seedance-2-0",
        kind: "video",
        unit: "second",
        creditsPerUnit: 1,
      },
    ],
  });
  const model = encodeModelRef("generic-video", "seedance-2-0");
  db.insert(videoTracks)
    .values({
      id: "track",
      projectId: "project",
      order: 0,
      prompt: "A hero walks",
      durationSec: 5,
      model,
      resolution: "720p",
      state: "queued",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  const task = new TaskCenter(db, {}).create({
    projectId: "project",
    type: "video_generation",
    model,
    relatedObject: { kind: "video_track", id: "track" },
  });
  return { db, task, candidates: () => db.select().from(videoCandidates).all() };
}

describe("旧视频回执审计回归", () => {
  beforeEach(() => {
    dataRoot = mkdtempSync(join(tmpdir(), "audit-legacy-video-"));
    previousDataRoot = process.env.MARKARTLAND_DATA_DIR;
    process.env.MARKARTLAND_DATA_DIR = dataRoot;
    vi.stubEnv("NEXT_PUBLIC_MARKARTLAND_DEPLOYMENT", "official");
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    for (const db of databases.splice(0)) db.$client.close();
    if (previousDataRoot === undefined) delete process.env.MARKARTLAND_DATA_DIR;
    else process.env.MARKARTLAND_DATA_DIR = previousDataRoot;
    rmSync(dataRoot, { recursive: true, force: true });
  });

  it.each([
    { personal: false, admin: false },
    { personal: true, admin: false },
    { personal: false, admin: true },
    { personal: true, admin: true },
  ])(
    "真实 transport timeout：personal=$personal admin=$admin 只派发一次并在重启后结算原回执",
    async ({ personal, admin }) => {
      const { db, task, candidates } = fixture(personal, admin);
      let submits = 0;
      let recovery = false;
      const polledIds: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>(async (input, init) => {
          if (init?.method === "POST") {
            submits++;
            return Response.json({ id: "timeout-receipt" });
          }
          if (String(input).includes("/tasks/")) {
            polledIds.push(String(input));
            return Response.json(
              recovery
                ? { status: "succeeded", url: "https://cdn.test/recovered.mp4" }
                : { status: "running" },
            );
          }
          return new Response(Buffer.from("fixture-mp4"), {
            headers: { "content-type": "video/mp4" },
          });
        }),
      );
      vi.useFakeTimers();
      const first = runVideoGeneration(db, task).then(
        () => null,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(302_000);
      expect(await first).toMatchObject({ retry: { retry: false } });
      vi.useRealTimers();
      expect(candidates()).toHaveLength(1);
      expect(candidates()[0]).toMatchObject({
        state: "remote_pending",
        remoteJobId: "timeout-receipt",
      });
      recovery = true;
      await runVideoGeneration(db, task, new AbortController().signal);
      expect(submits).toBe(1);
      expect(new Set(polledIds)).toEqual(
        new Set(["https://provider.test/v1/videos/tasks/timeout-receipt"]),
      );
      expect(candidates()).toHaveLength(1);
      expect(candidates()[0]).toMatchObject({ state: "succeeded", remoteJobId: "timeout-receipt" });
      const settlements = db.$client
        .prepare(
          "SELECT kind, COUNT(*) AS count FROM credit_ledger WHERE kind='settle' GROUP BY kind",
        )
        .all();
      expect(settlements).toEqual(!personal && !admin ? [{ kind: "settle", count: 1 }] : []);
    },
  );

  it.each([
    { personal: false, admin: false },
    { personal: true, admin: false },
    { personal: false, admin: true },
    { personal: true, admin: true },
  ])(
    "regression: personal=$personal admin=$admin 受理后超时重跑查询原 id（2026-09-30）",
    async ({ personal, admin }) => {
      const { db, task, candidates } = fixture(personal, admin);
      let submits = 0;
      let recovery = false;
      const polledIds: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>(async (input, init) => {
          if (init?.method === "POST") {
            submits++;
            return Response.json({ id: `accepted-${submits}` });
          }
          if (String(input).includes("/tasks/")) {
            polledIds.push(String(input));
            if (!recovery) throw new Error("fixture response lost after acceptance");
            return Response.json({ status: "succeeded", url: "https://cdn.test/recovered.mp4" });
          }
          return new Response(Buffer.from("fixture-mp4"), {
            headers: { "content-type": "video/mp4" },
          });
        }),
      );
      // 模拟旧版已落 jobId 的本地超时检查点，避免等待真实五分钟。
      db.insert(videoCandidates)
        .values({
          id: "checkpoint",
          projectId: "project",
          trackId: "track",
          taskId: task.id,
          billingReference: `video:${task.id}:shot:0`,
          state: "remote_pending",
          durationSec: 5,
          remoteJobId: "accepted-1",
          remoteProviderId: "generic-video",
          remoteModel: task.model,
          remoteState: "running",
          recoveryState: "pending",
          createdAt: 1,
        })
        .run();
      recovery = true;
      await runVideoGeneration(db, task);
      expect(submits).toBe(0);
      expect(polledIds).toEqual(["https://provider.test/v1/videos/tasks/accepted-1"]);
      expect(candidates()).toHaveLength(1);
      expect(candidates()[0]).toMatchObject({
        id: "checkpoint",
        state: "succeeded",
        remoteJobId: "accepted-1",
      });
    },
  );

  it("regression: 提交响应丢失的未知检查点阻止免费连接直接重发（2026-09-30）", async () => {
    const { db, task, candidates } = fixture(true, false);
    let submits = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => {
        submits++;
        throw new TypeError("response lost");
      }),
    );
    await expect(runVideoGeneration(db, task)).rejects.toMatchObject({ retry: { retry: false } });
    expect(candidates()).toHaveLength(1);
    expect(candidates()[0]).toMatchObject({ remoteState: "unknown", remoteJobId: null });
    await expect(runVideoGeneration(db, task)).rejects.toMatchObject({ retry: { retry: false } });
    expect(submits).toBe(1);
    expect(candidates()).toHaveLength(1);
  });

  it("多 shot 保留成功镜头，只有明确未受理的第二镜头重新提交", async () => {
    const { db, task, candidates } = fixture(true, false);
    db.update(videoTracks)
      .set({
        prompt: encodePerShotPromptDocument({
          shots: [
            { durationSec: 5, prompt: "first scene" },
            { durationSec: 5, prompt: "second scene" },
          ],
        }),
        durationSec: 10,
      })
      .run();
    const submitPrompts: string[] = [];
    let secondRejected = false;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        if (init?.method === "POST") {
          const payload = JSON.parse(String(init.body)) as { prompt: string };
          submitPrompts.push(payload.prompt);
          if (payload.prompt.includes("second scene") && !secondRejected) {
            secondRejected = true;
            return new Response("invalid", { status: 400 });
          }
          return Response.json({ id: `accepted-${submitPrompts.length}` });
        }
        if (String(input).includes("/tasks/"))
          return Response.json({ status: "succeeded", url: "https://cdn.test/result.mp4" });
        return new Response(Buffer.from("fixture-mp4"), {
          headers: { "content-type": "video/mp4" },
        });
      }),
    );
    vi.useFakeTimers();
    const first = runVideoGeneration(db, task).then(
      () => null,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await first).toMatchObject({ httpStatus: 400 });
    expect(candidates().filter((candidate) => candidate.state === "succeeded")).toHaveLength(1);
    const retry = runVideoGeneration(db, task);
    await vi.advanceTimersByTimeAsync(5_000);
    await retry;
    expect(submitPrompts.filter((prompt) => prompt.includes("first scene"))).toHaveLength(1);
    expect(submitPrompts.filter((prompt) => prompt.includes("second scene"))).toHaveLength(2);
    expect(candidates().filter((candidate) => candidate.state === "succeeded")).toHaveLength(3);
    expect(db.select().from(videoTracks).get()?.state).toBe("succeeded");
  });

  it("真实业务 failed 保留终态，重跑不会再派发", async () => {
    const { db, task, candidates } = fixture(true, false);
    let submits = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (_input, init) => {
        if (init?.method === "POST") {
          submits++;
          return Response.json({ id: "business-failed" });
        }
        return Response.json({ status: "failed", error: "fixture business rejection" });
      }),
    );
    vi.useFakeTimers();
    const first = runVideoGeneration(db, task).then(
      () => null,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await first).toMatchObject({
      code: "remote_generation_failed",
      retry: { retry: false },
    });
    expect(candidates()[0]).toMatchObject({
      state: "failed",
      remoteState: "failed",
      remoteJobId: "business-failed",
    });
    await expect(runVideoGeneration(db, task)).rejects.toMatchObject({
      code: "remote_generation_failed",
    });
    expect(submits).toBe(1);
  });

  it("恢复查询期间取消只保留迟到候选，不把轨道推进成功", async () => {
    const { db, task, candidates } = fixture(true, false);
    const controller = new AbortController();
    db.insert(videoCandidates)
      .values({
        id: "cancel-checkpoint",
        projectId: "project",
        trackId: "track",
        taskId: task.id,
        billingReference: `video:${task.id}:shot:0`,
        state: "remote_pending",
        durationSec: 5,
        remoteJobId: "accepted-before-cancel",
        remoteProviderId: "generic-video",
        remoteModel: task.model,
        remoteState: "running",
        recoveryState: "pending",
        createdAt: 1,
      })
      .run();
    let submits = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        if (init?.method === "POST") {
          submits++;
          throw new Error("unexpected resubmit");
        }
        if (String(input).includes("/tasks/")) {
          controller.abort();
          return Response.json({ status: "succeeded", url: "https://cdn.test/late.mp4" });
        }
        return new Response(Buffer.from("fixture-mp4"), {
          headers: { "content-type": "video/mp4" },
        });
      }),
    );
    await expect(runVideoGeneration(db, task, controller.signal)).rejects.toThrow("cancelled");
    expect(submits).toBe(0);
    expect(candidates()[0]).toMatchObject({
      state: "succeeded",
      remoteJobId: "accepted-before-cancel",
    });
    expect(db.select().from(videoTracks).get()).toMatchObject({
      state: "queued",
      selectedCandidateId: null,
    });
  });
});
