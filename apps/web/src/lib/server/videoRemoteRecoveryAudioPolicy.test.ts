/**
 * 恢复入库路径的原生音频策略（D-215）：恢复出来的视频与首次入库走同一个 `finalizeVideoForIngest`。
 *
 * 为何单独成文件：这里要 mock `./ffmpeg`，而 `videoRemoteRecovery.test.ts` 的用例不应受影响。
 * 命名分支：
 *   B-215-recover-keep        keep 策略不去音轨
 *   B-215-recover-mute        mute + 单镜头任务：去一次音轨后才写 succeeded
 *   B-215-recover-segment     mute + 同任务多镜头候选：不去音轨（拼接需要）
 *   B-215-recover-assumed     mute + 判不出镜头归属：按整轨处理并备注 audio_policy_assumed_whole_track
 *   B-215-recover-strip-fail  去音轨失败：候选保持可恢复态（blocked 退避），带码，绝不以未处理文件写 succeeded
 * fixture：generic-video 假远端，结果字节为 `mp4`；Data Root 为临时目录。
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
import { now } from "@markartland/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeVideoNativeAudioPolicy } from "./videoAudioPolicy";

const ffmpegState = vi.hoisted(() => ({
  calls: [] as string[][],
  fail: false,
  /** 每次调用瞬间读到的候选状态，证明去音轨发生在 succeeded 之前。 */
  snapshot: (): string[] => [],
  snapshots: [] as string[][],
}));

vi.mock("./ffmpeg", async () => {
  const actual = await vi.importActual<typeof import("./ffmpeg")>("./ffmpeg");
  return {
    ...actual,
    runFfmpeg: vi.fn(async (args: string[]) => {
      ffmpegState.calls.push(args);
      ffmpegState.snapshots.push(ffmpegState.snapshot());
      if (ffmpegState.fail) throw new Error("ffmpeg_strip_failed");
      writeFileSync(args[args.length - 1] as string, "muted bytes");
    }),
  };
});

import { recoverVideoRemoteResults } from "./videoRemoteRecovery";

let storageRoot: string;
let originalDataDir: string | undefined;

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  const timestamp = now();
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: timestamp })
    .run();
  db.insert(projects)
    .values({
      id: "p1",
      userId: "usr_1",
      name: "Project",
      createdAt: timestamp,
      updatedAt: timestamp,
    })
    .run();
  db.insert(providerConfigs)
    .values({
      id: "cfg_1",
      providerId: "generic-video",
      enabled: true,
      inputValues: { baseUrl: "https://video.test", apiKey: "key" },
      enabledModels: ["default"],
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
      createdAt: timestamp,
      updatedAt: timestamp,
    })
    .run();
  ffmpegState.snapshot = () =>
    db
      .select({ state: videoCandidates.state })
      .from(videoCandidates)
      .all()
      .map((row) => row.state);
  return db;
}

function seedCandidate(
  db: ReturnType<typeof makeDb>,
  id: string,
  overrides: Partial<typeof videoCandidates.$inferInsert> = {},
) {
  db.insert(videoCandidates)
    .values({
      id,
      projectId: "p1",
      trackId: "trk_1",
      state: "remote_pending",
      durationSec: 5,
      remoteJobId: `remote_${id}`,
      remoteProviderId: "generic-video",
      remoteModel: "default",
      remoteState: "running",
      recoveryState: "pending",
      recoverAfter: 1,
      taskId: "task_1",
      billingReference: "video:task_1:shot:0",
      createdAt: now(),
      ...overrides,
    })
    .run();
}

function stubRemote() {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input) => {
      if (String(input) === "https://cdn.test/recovered.mp4")
        return new Response(Buffer.from("mp4"));
      return Response.json({ status: "succeeded", url: "https://cdn.test/recovered.mp4" });
    }),
  );
}

const isStrip = (args: string[]) => args.includes("-an");

describe("恢复入库路径的原生音频策略（D-215）", () => {
  beforeEach(() => {
    ffmpegState.calls = [];
    ffmpegState.snapshots = [];
    ffmpegState.fail = false;
    storageRoot = mkdtempSync(join(tmpdir(), "mal-recovery-audio-"));
    originalDataDir = process.env.MARKARTLAND_DATA_DIR;
    process.env.MARKARTLAND_DATA_DIR = storageRoot;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (originalDataDir === undefined) delete process.env.MARKARTLAND_DATA_DIR;
    else process.env.MARKARTLAND_DATA_DIR = originalDataDir;
    rmSync(storageRoot, { recursive: true, force: true });
  });

  const row = (db: ReturnType<typeof makeDb>, id: string) =>
    db.select().from(videoCandidates).where(eq(videoCandidates.id, id)).get()!;

  it("B-215-recover-keep：keep 策略恢复入库不去音轨", async () => {
    const db = makeDb();
    seedCandidate(db, "c1");
    stubRemote();

    const result = await recoverVideoRemoteResults(db, { nowMs: now() });

    expect(result.recovered).toBe(1);
    expect(ffmpegState.calls.filter(isStrip)).toHaveLength(0);
    expect(row(db, "c1").state).toBe("succeeded");
  });

  it("B-215-recover-mute：mute + 单镜头任务去一次音轨，且发生在写 succeeded 之前", async () => {
    const db = makeDb();
    writeVideoNativeAudioPolicy(db, "mute");
    seedCandidate(db, "c1");
    stubRemote();

    const result = await recoverVideoRemoteResults(db, { nowMs: now() });

    expect(result.recovered).toBe(1);
    const strips = ffmpegState.calls
      .map((args, index) => ({ args, index }))
      .filter((x) => isStrip(x.args));
    expect(strips).toHaveLength(1);
    expect(ffmpegState.snapshots[strips[0]?.index ?? -1]).not.toContain("succeeded");
    const candidate = row(db, "c1");
    expect(candidate.state).toBe("succeeded");
    expect(candidate.errorReason ?? "").not.toContain("audio_policy_assumed");
  });

  it("B-215-recover-segment：mute + 同任务多镜头候选不去音轨", async () => {
    const db = makeDb();
    writeVideoNativeAudioPolicy(db, "mute");
    seedCandidate(db, "c1");
    seedCandidate(db, "c2", {
      billingReference: "video:task_1:shot:1",
      state: "succeeded",
      recoveryState: "none",
      remoteJobId: "remote_c2",
    });
    stubRemote();

    const result = await recoverVideoRemoteResults(db, { nowMs: now() });

    expect(result.recovered).toBe(1);
    expect(ffmpegState.calls.filter(isStrip)).toHaveLength(0);
    expect(row(db, "c1").errorReason ?? "").not.toContain("audio_policy_assumed");
  });

  it("B-215-recover-assumed：mute + 判不出镜头归属按整轨处理并备注", async () => {
    const db = makeDb();
    writeVideoNativeAudioPolicy(db, "mute");
    seedCandidate(db, "c1", { taskId: null, billingReference: null });
    stubRemote();

    const result = await recoverVideoRemoteResults(db, { nowMs: now() });

    expect(result.recovered).toBe(1);
    expect(ffmpegState.calls.filter(isStrip)).toHaveLength(1);
    const candidate = row(db, "c1");
    expect(candidate.state).toBe("succeeded");
    expect(candidate.errorReason).toContain("audio_policy_assumed_whole_track");
  });

  it("B-215-recover-strip-fail：去音轨失败候选保持可恢复态并带码，不写 succeeded", async () => {
    const db = makeDb();
    writeVideoNativeAudioPolicy(db, "mute");
    seedCandidate(db, "c1");
    ffmpegState.fail = true;
    stubRemote();
    const timestamp = now();

    const result = await recoverVideoRemoteResults(db, { nowMs: timestamp });

    expect(result).toMatchObject({ recovered: 0, blocked: 1 });
    const candidate = row(db, "c1");
    expect(candidate.state).toBe("remote_pending");
    expect(candidate.recoveryState).toBe("blocked");
    expect(candidate.filePath).toBeNull();
    expect(candidate.errorReason).toContain("video_audio_strip_failed");
    expect(candidate.recoverAfter).toBeGreaterThan(timestamp);
  });
});
