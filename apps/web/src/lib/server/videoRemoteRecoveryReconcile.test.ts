/**
 * 无作业号的 `submission_unknown` 候选对账（D-211）：恢复循环向 ComfyUI 网关按候选 id 核对，
 * 找到则转常规恢复、连续两次确认不存在才标「未受理」、不确定一律保持原状直到超时转人工。
 *
 * 守护的契约：对账函数是注入的替身（不发任何网络请求）；absent 必须连续两次且间隔一个恢复周期，
 * 中间夹一次 unknown 就清零；`client_id` 就是候选 id；非 ComfyUI 的候选仍走旧的「等够时间转人工」。
 * 时间控制：所有用例传固定 `nowMs`，不依赖真实时钟。本批只写状态，不重提、不释放预占。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  comfyApiFiles,
  createDb,
  eq,
  projects,
  providerConfigs,
  runMigrations,
  users,
  videoCandidates,
  videoTracks,
} from "@markartland/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComfyReconcileResult } from "./comfyClient";
import { recoverVideoRemoteResults } from "./videoRemoteRecovery";

const SUBMITTED_AT = 1_000_000;
/** 提交后 3 分钟：已过「防止与在途提交撞车」的最短等待，但还没到 5 分钟的转人工上限。 */
const T_AGE_3MIN = SUBMITTED_AT + 180_000;
const RECOVERY_INTERVAL = 30_000;

let storageRoot: string;
let originalDataDir: string | undefined;

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

function seed(db: ReturnType<typeof makeDb>, providerId: string, candidateId = "cnd_unk") {
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "p1", userId: "usr_1", name: "Project", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(providerConfigs)
    .values({
      id: "cfg_1",
      providerId,
      enabled: true,
      inputValues: { baseUrl: "http://gw.test" },
      enabledModels: ["default"],
      concurrency: null,
      rateLimitPerMin: null,
      lastTestAt: null,
      lastTestOk: null,
    })
    .run();
  db.insert(videoTracks)
    .values({
      id: "trk_1",
      projectId: "p1",
      order: 0,
      prompt: "hero runs",
      durationSec: 5,
      model: "default",
      state: "failed",
      failureReason: "x",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(videoCandidates)
    .values({
      id: candidateId,
      projectId: "p1",
      trackId: "trk_1",
      taskId: "tsk_1",
      state: "submission_unknown",
      durationSec: 5,
      remoteJobId: null,
      remoteProviderId: providerId,
      remoteModel: "comfyui-video:wf_1",
      remoteState: "unknown",
      recoveryState: "pending",
      remoteSubmittedAt: SUBMITTED_AT,
      lastPolledAt: SUBMITTED_AT,
      createdAt: 1,
    })
    .run();
}

const candidateRow = (db: ReturnType<typeof makeDb>) =>
  db.select().from(videoCandidates).where(eq(videoCandidates.id, "cnd_unk")).get()!;

const reconcileReturning = (...results: ComfyReconcileResult[]) => {
  const queue = [...results];
  return vi.fn(async () => queue.shift() ?? { state: "unknown" as const, reason: "exhausted" });
};

describe("无作业号 submission_unknown 对账", () => {
  beforeEach(() => {
    storageRoot = mkdtempSync(join(tmpdir(), "mal-reconcile-"));
    originalDataDir = process.env.MARKARTLAND_DATA_DIR;
    process.env.MARKARTLAND_DATA_DIR = storageRoot;
  });
  afterEach(() => {
    if (originalDataDir === undefined) delete process.env.MARKARTLAND_DATA_DIR;
    else process.env.MARKARTLAND_DATA_DIR = originalDataDir;
    vi.unstubAllGlobals();
    rmSync(storageRoot, { recursive: true, force: true });
  });

  it("用候选 id 作 client_id、网关地址取自 provider 配置、sinceMs 取提交时刻", async () => {
    const db = makeDb();
    seed(db, "comfyui");
    const reconcile = reconcileReturning({ state: "unknown", reason: "x" });
    await recoverVideoRemoteResults(db, { nowMs: T_AGE_3MIN, reconcile });
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(reconcile).toHaveBeenCalledWith("http://gw.test", "cnd_unk", {
      sinceMs: SUBMITTED_AT,
    });
    db.$client.close();
  });

  it("found → 写回 promptId 转常规恢复（remote_pending，立即可被下一次扫描接手）", async () => {
    const db = makeDb();
    seed(db, "comfyui");
    db.insert(comfyApiFiles)
      .values({ id: "wf_1", name: "wf", kind: "video", json: "{}", createdAt: 1 })
      .run();
    // 同一轮里转成 remote_pending 的候选立刻被常规恢复接手：网关历史里还没有结果 → 仍在跑。
    const fetchMock = vi.fn(async () => Response.json({}));
    vi.stubGlobal("fetch", fetchMock);
    const result = await recoverVideoRemoteResults(db, {
      nowMs: T_AGE_3MIN,
      reconcile: reconcileReturning({ state: "found", promptId: "pid-9" }),
    });
    expect(fetchMock.mock.calls.map((call) => String((call as unknown[])[0]))).toEqual([
      "http://gw.test/history/pid-9",
    ]);
    expect(result).toMatchObject({ pending: 1, checked: 1 });
    expect(candidateRow(db)).toMatchObject({
      state: "remote_pending",
      remoteJobId: "pid-9",
      remoteState: "running",
      errorReason: null,
    });
    db.$client.close();
  });

  it("absent 需连续两次：第一次只记账并退避一个恢复周期，周期内不重复查询", async () => {
    const db = makeDb();
    seed(db, "comfyui");
    const reconcile = reconcileReturning({ state: "absent" }, { state: "absent" });
    const first = await recoverVideoRemoteResults(db, { nowMs: T_AGE_3MIN, reconcile });
    expect(first).toMatchObject({ pending: 1, failed: 0 });
    expect(candidateRow(db)).toMatchObject({
      state: "submission_unknown",
      remoteJobId: null,
      recoverAfter: T_AGE_3MIN + RECOVERY_INTERVAL,
    });
    expect(candidateRow(db).errorReason).toContain("comfy_submission_reconciling");

    // 周期没过：不再查询，状态不变。
    await recoverVideoRemoteResults(db, { nowMs: T_AGE_3MIN + 1_000, reconcile });
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(candidateRow(db).state).toBe("submission_unknown");
    db.$client.close();
  });

  it("连续第二次 absent → 标记未受理（failed + remoteState=not_accepted），本批不重提", async () => {
    const db = makeDb();
    seed(db, "comfyui");
    const reconcile = reconcileReturning({ state: "absent" }, { state: "absent" });
    await recoverVideoRemoteResults(db, { nowMs: T_AGE_3MIN, reconcile });
    const second = await recoverVideoRemoteResults(db, {
      nowMs: T_AGE_3MIN + RECOVERY_INTERVAL,
      reconcile,
    });
    expect(second.failed).toBe(1);
    const row = candidateRow(db);
    expect(row).toMatchObject({ state: "failed", remoteState: "not_accepted", remoteJobId: null });
    expect(row.errorReason).toContain("[comfy_submission_not_delivered]");
    db.$client.close();
  });

  it("判未受理时通知任务中心重新入队一次（reconciled_absent）；第一次 absent、found、blocked 都不通知", async () => {
    const db = makeDb();
    seed(db, "comfyui");
    const requeueTask = vi.fn();
    const reconcile = reconcileReturning({ state: "absent" }, { state: "absent" });
    await recoverVideoRemoteResults(db, { nowMs: T_AGE_3MIN, reconcile, requeueTask });
    expect(requeueTask).not.toHaveBeenCalled();
    await recoverVideoRemoteResults(db, {
      nowMs: T_AGE_3MIN + RECOVERY_INTERVAL,
      reconcile,
      requeueTask,
    });
    expect(requeueTask).toHaveBeenCalledTimes(1);
    expect(requeueTask).toHaveBeenCalledWith("tsk_1");
    // 候选已 failed，再扫描不会重复通知。
    await recoverVideoRemoteResults(db, {
      nowMs: T_AGE_3MIN + 2 * RECOVERY_INTERVAL,
      reconcile,
      requeueTask,
    });
    expect(requeueTask).toHaveBeenCalledTimes(1);
    db.$client.close();

    const other = makeDb();
    seed(other, "comfyui");
    const quiet = vi.fn();
    await recoverVideoRemoteResults(other, {
      nowMs: SUBMITTED_AT + 300_000,
      reconcile: reconcileReturning({ state: "unknown", reason: "x" }),
      requeueTask: quiet,
    });
    expect(candidateRow(other).state).toBe("blocked");
    expect(quiet).not.toHaveBeenCalled();
    other.$client.close();
  });

  it("requeueTask 抛错不影响候选的未受理标记与整轮扫描", async () => {
    const db = makeDb();
    seed(db, "comfyui");
    const reconcile = reconcileReturning({ state: "absent" }, { state: "absent" });
    const requeueTask = vi.fn(() => {
      throw new Error("center down");
    });
    await recoverVideoRemoteResults(db, { nowMs: T_AGE_3MIN, reconcile, requeueTask });
    const second = await recoverVideoRemoteResults(db, {
      nowMs: T_AGE_3MIN + RECOVERY_INTERVAL,
      reconcile,
      requeueTask,
    });
    expect(second.failed).toBe(1);
    expect(candidateRow(db)).toMatchObject({ state: "failed", remoteState: "not_accepted" });
    db.$client.close();
  });

  it("两次 absent 之间夹一次 unknown 会清零连续计数", async () => {
    const db = makeDb();
    seed(db, "comfyui");
    const reconcile = reconcileReturning(
      { state: "absent" },
      { state: "unknown", reason: "queue_http_500" },
      { state: "absent" },
    );
    let at = T_AGE_3MIN;
    for (let i = 0; i < 3; i += 1) {
      await recoverVideoRemoteResults(db, { nowMs: at, reconcile });
      at += RECOVERY_INTERVAL;
    }
    expect(reconcile).toHaveBeenCalledTimes(3);
    expect(candidateRow(db)).toMatchObject({ state: "submission_unknown" });
    db.$client.close();
  });

  it("unknown 在超时前保持 submission_unknown 并退避；超过 5 分钟才转 blocked", async () => {
    const db = makeDb();
    seed(db, "comfyui");
    const reconcile = reconcileReturning(
      { state: "unknown", reason: "queue_shape_unrecognized" },
      { state: "unknown", reason: "queue_shape_unrecognized" },
    );
    const early = await recoverVideoRemoteResults(db, { nowMs: T_AGE_3MIN, reconcile });
    expect(early).toMatchObject({ pending: 1, blocked: 0 });
    expect(candidateRow(db).state).toBe("submission_unknown");

    const late = await recoverVideoRemoteResults(db, {
      nowMs: SUBMITTED_AT + 300_000,
      reconcile,
    });
    expect(late.blocked).toBe(1);
    expect(candidateRow(db)).toMatchObject({ state: "blocked", recoveryState: "blocked" });
    db.$client.close();
  });

  it("提交不满 2 分钟不对账（可能还有在途的 /prompt 请求）", async () => {
    const db = makeDb();
    seed(db, "comfyui");
    const reconcile = reconcileReturning({ state: "absent" });
    await recoverVideoRemoteResults(db, { nowMs: SUBMITTED_AT + 60_000, reconcile });
    expect(reconcile).not.toHaveBeenCalled();
    expect(candidateRow(db).state).toBe("submission_unknown");
    db.$client.close();
  });

  it("对账函数自己抛错按 unknown 处理，不让整轮扫描崩溃", async () => {
    const db = makeDb();
    seed(db, "comfyui");
    const reconcile = vi.fn(async () => {
      throw new Error("boom");
    });
    const result = await recoverVideoRemoteResults(db, { nowMs: T_AGE_3MIN, reconcile });
    expect(result.pending).toBe(1);
    expect(candidateRow(db).state).toBe("submission_unknown");
    db.$client.close();
  });

  it("非 ComfyUI 的候选不对账，仍按旧规则等够 5 分钟转 blocked", async () => {
    const db = makeDb();
    seed(db, "generic-video");
    const reconcile = reconcileReturning({ state: "absent" });
    const early = await recoverVideoRemoteResults(db, { nowMs: T_AGE_3MIN, reconcile });
    expect(early.checked).toBe(0);
    const late = await recoverVideoRemoteResults(db, {
      nowMs: SUBMITTED_AT + 300_000,
      reconcile,
    });
    expect(late.blocked).toBe(1);
    expect(reconcile).not.toHaveBeenCalled();
    expect(candidateRow(db).state).toBe("blocked");
    db.$client.close();
  });
});
