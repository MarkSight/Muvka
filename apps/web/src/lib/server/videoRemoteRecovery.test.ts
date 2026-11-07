/**
 * 远端视频任务的结果回收测试：本地轮询超时后，按冻结的生成快照把远端已完成的视频接回候选。
 *
 * 守护的契约：回收身份来自候选行上的 `generationSnapshotRef`（冻结的提示词、参考素材 hash、profile
 * 与工作流指纹），不读当前轨道参数；只有输入未变化且没有已选候选时才允许自动选中，本文件覆盖的都是
 * 不满足该条件的路径——只落候选行，不改现有选中；快照被改动或指纹不匹配的候选直接标记失败。
 *
 * 为什么认冻结快照：用户在等待期间可能改提示词或参考素材，按当前值回捞会把另一个请求的结果记到这条轨上。
 * 历史：2026-06-22 远端迟到结果没有接入口、可能丢结果或覆盖选中，见
 * docs/fixlog/20260622-视频远端结果超时回收.md。
 * 时间控制：用例把固定时间戳传给 `nowMs`，并用 stub 的 fetch 模拟远端状态，不依赖真实时钟与网络。
 */
import { mkdtempSync, rmSync } from "node:fs";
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
} from "@muvka/db";
import {
  type GenerationMode,
  type GenerationSnapshot,
  computeSnapshotCanonicalHash,
  now,
} from "@muvka/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const probeMocks = vi.hoisted(() => ({
  execFile: vi.fn(async () => ({ stdout: "0\n", stderr: "" })),
  execSync: vi.fn(() => "0\n"),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const execFile = Object.assign(vi.fn(), { [promisify.custom]: probeMocks.execFile });
  return {
    ...actual,
    default: { ...actual, execSync: probeMocks.execSync, execFile },
    execSync: probeMocks.execSync,
    execFile,
  };
});
vi.mock("./commerce", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./commerce")>();
  return { ...actual, settleRecoveredRequest: vi.fn(actual.settleRecoveredRequest) };
});
import { settleRecoveredRequest } from "./commerce";
import {
  LINK_REFRESH_LIMIT,
  RECOVERY_INTERRUPT_WINDOW_MS,
  abandonVideoCandidateRecovery,
  interruptBackoffMs,
  markVideoRemoteSubmitted,
  markVideoRemoteUnknownReceipt,
  readVideoRemoteRecoveryView,
  recheckVideoCandidateRecovery,
  recoverVideoRemoteResults,
  snapshotInputFingerprint,
  verifyFrozenVideoSnapshot,
  videoTrackInputFingerprint,
} from "./videoRemoteRecovery";

let storageRoot: string;
let originalDataDir: string | undefined;

/**
 * 造一个 canonical hash 已算好的生成快照 JSON；缺省值是文本模式、5 秒、无参考素材。
 */
function frozenSnapshot(
  input: {
    prompt?: string;
    durationSec?: number;
    mode?: GenerationMode;
    references?: GenerationSnapshot["references"];
    generateAudio?: boolean;
    profileId?: string;
    profileVersion?: number;
    workflowHash?: string;
  } = {},
): string {
  const snapshot: GenerationSnapshot = {
    snapshotId: "snapshot-test",
    mode: input.mode ?? "text",
    planRef: { planId: "plan-test", revision: 1 },
    groupId: "group-test",
    profileRef: {
      profileId: input.profileId ?? "profile-test",
      profileVersion: input.profileVersion ?? 1,
    },
    adapter: "test@1",
    ...(input.workflowHash ? { workflowHash: input.workflowHash } : {}),
    prompt: { stage: "creative_instruction", final: input.prompt ?? "hero runs" },
    parameters: {
      targetDurationMs: (input.durationSec ?? 5) * 1000,
      providerDurationSec: input.durationSec ?? 5,
      resolution: null,
      aspectRatio: null,
      seed: null,
      generateAudio: input.generateAudio ?? false,
      frameCount: null,
    },
    references: input.references ?? [],
    canonicalHash: "pending",
  };
  snapshot.canonicalHash = computeSnapshotCanonicalHash(snapshot);
  return JSON.stringify(snapshot);
}

/** 每个用例一套 :memory: 库，跑完迁移即可用。 */
function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

/** 预置用户、项目与一张启用的 generic-video 凭证；时间戳由调用方传入，与用例的时间线保持一致。 */
function seedProject(db: ReturnType<typeof makeDb>, timestamp: number) {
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
      concurrency: null,
      rateLimitPerMin: null,
      lastTestAt: null,
      lastTestOk: null,
    })
    .run();
}

/** 造一条超时失败的视频轨；`overrides` 用来改状态、提示词或快照。 */
function seedTrack(
  db: ReturnType<typeof makeDb>,
  overrides: Partial<typeof videoTracks.$inferInsert> = {},
) {
  const timestamp = now();
  db.insert(videoTracks)
    .values({
      id: "trk_1",
      projectId: "p1",
      order: 0,
      prompt: "hero runs",
      durationSec: 5,
      model: "default",
      state: "failed",
      failureReason: "Generation timed out after 5 minutes",
      createdAt: timestamp,
      updatedAt: timestamp,
      ...overrides,
    })
    .run();
}

/** 造一条等待回收的远端候选；`recoverAfter` 固定为 1 ms，保证下一轮扫描立刻处理。 */
function seedRecoverableCandidate(
  db: ReturnType<typeof makeDb>,
  overrides: Partial<typeof videoCandidates.$inferInsert> = {},
) {
  const timestamp = now();
  db.insert(videoCandidates)
    .values({
      id: "cnd_recover",
      projectId: "p1",
      trackId: "trk_1",
      state: "remote_pending",
      durationSec: 5,
      remoteJobId: "remote_1",
      remoteProviderId: "generic-video",
      remoteModel: "default",
      remoteState: "running",
      recoveryState: "pending",
      recoverAfter: 1,
      inputFingerprint: videoTrackInputFingerprint({
        prompt: "hero runs",
        durationSec: 5,
        model: "default",
      }),
      createdAt: timestamp,
      ...overrides,
    })
    .run();
}

describe("video remote recovery", () => {
  beforeEach(() => {
    probeMocks.execFile.mockReset().mockResolvedValue({ stdout: "0\n", stderr: "" });
    probeMocks.execSync.mockClear();
    storageRoot = mkdtempSync(join(tmpdir(), "mal-video-recovery-&-"));
    originalDataDir = process.env.MUVKA_DATA_DIR;
    process.env.MUVKA_DATA_DIR = storageRoot;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (originalDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
    else process.env.MUVKA_DATA_DIR = originalDataDir;
    rmSync(storageRoot, { recursive: true, force: true });
  });

  // docs/fixlog/2026-09-30-audit-media-poll.md
  it.each([503, 429, "network"] as const)(
    "regression: 回收查询 %s 保留回执并退避，下一次 200 收回同一结果（2026-09-30）",
    async (failure) => {
      const db = makeDb();
      const timestamp = now();
      seedProject(db, timestamp);
      seedTrack(db);
      seedRecoverableCandidate(db);
      let polls = 0;
      const calls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>(async (input, init) => {
          calls.push(`${init?.method ?? "GET"} ${input}`);
          if (String(input) === "https://cdn.test/recovered.mp4")
            return new Response(Buffer.from("mp4"));
          if (++polls === 1) {
            if (failure === "network") throw new TypeError("temporary disconnect");
            return new Response("unavailable", { status: failure });
          }
          return Response.json({ status: "succeeded", url: "https://cdn.test/recovered.mp4" });
        }),
      );
      const first = await recoverVideoRemoteResults(db, { nowMs: timestamp });
      expect(first).toMatchObject({ pending: 1, failed: 0, recovered: 0 });
      const pending = db
        .select()
        .from(videoCandidates)
        .where(eq(videoCandidates.id, "cnd_recover"))
        .get()!;
      expect(pending).toMatchObject({
        state: "remote_pending",
        remoteJobId: "remote_1",
        recoveryState: "pending",
        filePath: null,
      });
      expect(pending.recoverAfter).toBeGreaterThan(timestamp);
      const second = await recoverVideoRemoteResults(db, { nowMs: pending.recoverAfter! });
      expect(second).toMatchObject({ recovered: 1, failed: 0 });
      expect(
        db.select().from(videoCandidates).where(eq(videoCandidates.id, "cnd_recover")).get(),
      ).toMatchObject({ state: "succeeded", remoteJobId: "remote_1" });
      expect(calls.every((call) => call.startsWith("GET"))).toBe(true);
      expect(calls.filter((call) => call.includes("/tasks/remote_1"))).toHaveLength(2);
      db.$client.close();
    },
  );

  it.each([
    'x" & echo AUDIT_MARKER & rem "',
    "storage/videos/existing.mp4",
    "file:///tmp/out.mp4",
    "data:video/mp4;base64,AAAA",
  ])("拒绝供应商返回的非远程视频地址：%s", async (url) => {
    const db = makeDb();
    const timestamp = now();
    seedProject(db, timestamp);
    seedTrack(db);
    seedRecoverableCandidate(db);
    const fetchMock = vi.fn(async () => Response.json({ status: "succeeded", url }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await recoverVideoRemoteResults(db, { nowMs: timestamp });
    expect(result.blocked).toBe(1);
    expect(result.recovered).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(probeMocks.execFile).not.toHaveBeenCalled();
    expect(probeMocks.execSync).not.toHaveBeenCalled();
    const candidate = db
      .select()
      .from(videoCandidates)
      .where(eq(videoCandidates.id, "cnd_recover"))
      .get();
    expect(candidate?.filePath).toBeNull();
    expect(candidate?.recoveryState).toBe("blocked");
  });

  it.each(["0\n", "", null])(
    "原生音画恢复以参数数组检查实际文件路径，音轨输出 %j",
    async (stdout) => {
      const db = makeDb();
      const timestamp = now();
      seedProject(db, timestamp);
      seedTrack(db);
      seedRecoverableCandidate(db, { remoteProviderId: "seedance-volcengine" });
      db.update(providerConfigs).set({ providerId: "seedance-volcengine" }).run();
      if (stdout === null) probeMocks.execFile.mockRejectedValue(new Error("ffprobe unavailable"));
      else probeMocks.execFile.mockResolvedValue({ stdout, stderr: "" });
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request) => {
          if (String(input).includes("/contents/generations/tasks/remote_1")) {
            return Response.json({
              status: "succeeded",
              content: { video_url: " https://cdn.test/out.mp4 ", generate_audio: true },
            });
          }
          if (String(input) === "https://cdn.test/out.mp4") {
            return new Response(Buffer.from("mp4"), { headers: { "content-type": "video/mp4" } });
          }
          throw new Error(`unexpected fetch: ${String(input)}`);
        }),
      );
      const result = await recoverVideoRemoteResults(db, { nowMs: timestamp });
      expect(result.recovered).toBe(1);
      expect(probeMocks.execSync).not.toHaveBeenCalled();
      const candidate = db
        .select()
        .from(videoCandidates)
        .where(eq(videoCandidates.id, "cnd_recover"))
        .get();
      expect(probeMocks.execFile).toHaveBeenCalledWith(
        "ffprobe",
        [
          "-v",
          "error",
          "-select_streams",
          "a:0",
          "-show_entries",
          "stream=index",
          "-of",
          "csv=p=0",
          join(storageRoot, candidate?.filePath ?? ""),
        ],
        expect.objectContaining({ timeout: 10_000, encoding: "utf-8" }),
      );
      expect(candidate?.errorReason?.includes("audio track is missing") ?? false).toBe(
        stdout === "",
      );
    },
  );

  it("私有网关结果 URL 恢复时带白名单，不再 url_forbidden", async () => {
    const db = makeDb();
    const timestamp = now();
    seedProject(db, timestamp);
    seedTrack(db);
    seedRecoverableCandidate(db);
    // 局域网网关：provider 源站是私网地址，结果 URL 与它同源，其余出站目标仍受策略限制
    db.update(providerConfigs)
      .set({ inputValues: { baseUrl: "http://192.168.50.7:8191", apiKey: "key" } })
      .run();
    const resultUrl = "http://192.168.50.7:8191/files/out.mp4";
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input) => {
        if (String(input) === resultUrl) return new Response(Buffer.from("mp4"));
        return Response.json({ status: "succeeded", url: resultUrl });
      }),
    );
    const result = await recoverVideoRemoteResults(db, { nowMs: timestamp });
    expect(result).toMatchObject({ recovered: 1, failed: 0, blocked: 0 });
    expect(
      db.select().from(videoCandidates).where(eq(videoCandidates.id, "cnd_recover")).get(),
    ).toMatchObject({ state: "succeeded" });
    db.$client.close();
  });

  it("recovers a legacy timed-out video as an unselected, explicitly unverifiable candidate", async () => {
    const db = makeDb();
    const timestamp = now();
    seedProject(db, timestamp);
    seedTrack(db);
    seedRecoverableCandidate(db);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url === "https://video.test/v1/videos/tasks/remote_1") {
          return Response.json({ status: "succeeded", url: "https://cdn.test/out.mp4" });
        }
        if (url === "https://cdn.test/out.mp4") {
          return new Response(Buffer.from("mp4"), {
            headers: { "content-type": "video/mp4" },
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    const result = await recoverVideoRemoteResults(db, { nowMs: timestamp });

    const candidate = db
      .select()
      .from(videoCandidates)
      .where(eq(videoCandidates.id, "cnd_recover"))
      .get();
    const track = db.select().from(videoTracks).where(eq(videoTracks.id, "trk_1")).get();
    expect(result.recovered).toBe(1);
    expect(candidate?.state).toBe("succeeded");
    expect(candidate?.recoveryState).toBe("recovered");
    expect(candidate?.filePath).toContain("storage/videos/");
    expect(track?.selectedCandidateId).toBeNull();
    expect(track?.state).toBe("succeeded");
    expect(candidate?.errorReason).toContain("legacy_unverifiable");
  });

  it("regression: keeps a late remote result as an unselected candidate when a newer video is already selected (2026-06-22)", async () => {
    const db = makeDb();
    const timestamp = now();
    seedProject(db, timestamp);
    seedTrack(db, { selectedCandidateId: "cnd_selected", state: "succeeded" });
    db.insert(videoCandidates)
      .values({
        id: "cnd_selected",
        projectId: "p1",
        trackId: "trk_1",
        state: "succeeded",
        filePath: "data:storage/videos/newer.mp4",
        durationSec: 5,
        createdAt: timestamp,
      })
      .run();
    seedRecoverableCandidate(db);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url === "https://video.test/v1/videos/tasks/remote_1") {
          return Response.json({ status: "succeeded", url: "https://cdn.test/late.mp4" });
        }
        if (url === "https://cdn.test/late.mp4") {
          return new Response(Buffer.from("mp4"), {
            headers: { "content-type": "video/mp4" },
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    await recoverVideoRemoteResults(db, { nowMs: timestamp });

    const candidate = db
      .select()
      .from(videoCandidates)
      .where(eq(videoCandidates.id, "cnd_recover"))
      .get();
    const track = db.select().from(videoTracks).where(eq(videoTracks.id, "trk_1")).get();
    expect(candidate?.state).toBe("succeeded");
    expect(candidate?.filePath).toContain("storage/videos/");
    expect(track?.selectedCandidateId).toBe("cnd_selected");
  });

  it("recovery uses snapshot ref fingerprint instead of current track params", async () => {
    const db = makeDb();
    const timestamp = now();
    seedProject(db, timestamp);
    // 轨道提示词与提交时不一致——模拟用户在提交后改了提示词。回收必须用快照 ref，不用当前提示词。
    seedTrack(db, { prompt: "villain walks slowly" });
    const snapshotRef = frozenSnapshot();
    seedRecoverableCandidate(db, {
      generationSnapshotRef: snapshotRef,
      inputFingerprint: snapshotInputFingerprint(snapshotRef, {
        prompt: "",
        durationSec: 5,
        model: "default",
      }),
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url === "https://video.test/v1/videos/tasks/remote_1") {
          db.update(videoTracks)
            .set({
              prompt: "current asset and prompt changed while polling",
              generationSnapshotRef: frozenSnapshot({ prompt: "newer request" }),
            })
            .where(eq(videoTracks.id, "trk_1"))
            .run();
          return Response.json({ status: "succeeded", url: "https://cdn.test/out.mp4" });
        }
        if (url === "https://cdn.test/out.mp4") {
          return new Response(Buffer.from("mp4"), {
            headers: { "content-type": "video/mp4" },
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    await recoverVideoRemoteResults(db, { nowMs: timestamp });

    const candidate = db
      .select()
      .from(videoCandidates)
      .where(eq(videoCandidates.id, "cnd_recover"))
      .get();
    expect(candidate?.state).toBe("succeeded");
    expect(candidate?.errorReason).toBeNull();
    // 回收身份来自冻结的请求，但选中仍归生成后的质量门管。
    const track = db.select().from(videoTracks).where(eq(videoTracks.id, "trk_1")).get();
    expect(track?.selectedCandidateId).toBeNull();
  });

  it("recovery uses frozen reference hashes even when current track inputs change", async () => {
    const db = makeDb();
    const timestamp = now();
    seedProject(db, timestamp);
    // 轨道参数里没有参考素材，但候选是按带参考素材提交的。回收读的是快照 ref（里面有参考素材），
    // 并用它匹配候选指纹。
    seedTrack(db, { state: "generating" });
    const snapshotRef = frozenSnapshot({
      mode: "reference",
      references: [
        {
          materialId: "mat_a",
          contentHash: "ref_hash_A",
          semanticRole: "identity",
          providerRole: "reference_image",
          order: 0,
        },
        {
          materialId: "mat_b",
          contentHash: "ref_hash_B",
          semanticRole: "scene",
          providerRole: "reference_image",
          order: 1,
        },
      ],
    });
    seedRecoverableCandidate(db, {
      inputFingerprint: snapshotInputFingerprint(snapshotRef, {
        prompt: "",
        durationSec: 5,
        model: "default",
      }),
      generationSnapshotRef: snapshotRef,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url === "https://video.test/v1/videos/tasks/remote_1") {
          return Response.json({ status: "succeeded", url: "https://cdn.test/ref_match.mp4" });
        }
        if (url === "https://cdn.test/ref_match.mp4") {
          return new Response(Buffer.from("mp4"), {
            headers: { "content-type": "video/mp4" },
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    await recoverVideoRemoteResults(db, { nowMs: timestamp });

    const candidate = db
      .select()
      .from(videoCandidates)
      .where(eq(videoCandidates.id, "cnd_recover"))
      .get();
    expect(candidate?.state).toBe("succeeded");
    // 当前轨道参数里没有这些参考素材，但以快照为准；回收不会自动选中。
    const track = db.select().from(videoTracks).where(eq(videoTracks.id, "trk_1")).get();
    expect(track?.selectedCandidateId).toBeNull();
  });

  it("marks a profile or workflow fingerprint mismatch without re-reading current track inputs", async () => {
    const db = makeDb();
    const timestamp = now();
    seedProject(db, timestamp);
    seedTrack(db, { state: "generating" });
    const snapshotRef = frozenSnapshot({
      mode: "reference",
      profileId: "profile-v2",
      profileVersion: 2,
      workflowHash: "workflow-b",
      references: [
        {
          materialId: "mat_a",
          contentHash: "hash-a",
          semanticRole: "identity",
          providerRole: "reference_image",
          order: 0,
        },
      ],
    });
    seedRecoverableCandidate(db, {
      inputFingerprint: videoTrackInputFingerprint({
        prompt: "hero runs",
        durationSec: 5,
        model: "default",
        referenceHashes: ["hash-a"],
        mode: "reference",
        profileId: "profile-v1",
        profileVersion: 1,
        workflowHash: "workflow-a",
      }),
      generationSnapshotRef: snapshotRef,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url === "https://video.test/v1/videos/tasks/remote_1") {
          return Response.json({ status: "succeeded", url: "https://cdn.test/model_stale.mp4" });
        }
        if (url === "https://cdn.test/model_stale.mp4") {
          return new Response(Buffer.from("mp4"), {
            headers: { "content-type": "video/mp4" },
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    await recoverVideoRemoteResults(db, { nowMs: timestamp });

    const candidate = db
      .select()
      .from(videoCandidates)
      .where(eq(videoCandidates.id, "cnd_recover"))
      .get();
    expect(candidate?.state).toBe("succeeded");
    expect(candidate?.errorReason).toContain("snapshot_fingerprint_mismatch");
  });
});

describe("videoTrackInputFingerprint", () => {
  it("produces same hash for same inputs", () => {
    const a = videoTrackInputFingerprint({ prompt: "hello", durationSec: 5, model: "m1" });
    const b = videoTrackInputFingerprint({ prompt: "hello", durationSec: 5, model: "m1" });
    expect(a).toBe(b);
  });

  it("changes when referenceHashes differ", () => {
    const a = videoTrackInputFingerprint({
      prompt: "hello",
      durationSec: 5,
      model: "m1",
      referenceHashes: ["ref_a"],
    });
    const b = videoTrackInputFingerprint({
      prompt: "hello",
      durationSec: 5,
      model: "m1",
      referenceHashes: ["ref_b"],
    });
    expect(a).not.toBe(b);
  });

  it("changes when generateAudio differs", () => {
    const a = videoTrackInputFingerprint({
      prompt: "hello",
      durationSec: 5,
      model: "m1",
      generateAudio: false,
    });
    const b = videoTrackInputFingerprint({
      prompt: "hello",
      durationSec: 5,
      model: "m1",
      generateAudio: true,
    });
    expect(a).not.toBe(b);
  });

  it("changes when carrier mode, profile version or workflow changes", () => {
    const base = {
      prompt: "hello",
      durationSec: 5,
      model: "m1",
      mode: "reference",
      profileId: "profile-a",
      profileVersion: 1,
      workflowHash: "workflow-a",
    };
    const fingerprint = videoTrackInputFingerprint(base);
    expect(videoTrackInputFingerprint({ ...base, mode: "first" })).not.toBe(fingerprint);
    expect(videoTrackInputFingerprint({ ...base, profileVersion: 2 })).not.toBe(fingerprint);
    expect(videoTrackInputFingerprint({ ...base, workflowHash: "workflow-b" })).not.toBe(
      fingerprint,
    );
  });

  it("ignores undefined referenceHashes and generateAudio for backwards compatibility", () => {
    const legacy = videoTrackInputFingerprint({ prompt: "hello", durationSec: 5, model: "m1" });
    const explicit = videoTrackInputFingerprint({
      prompt: "hello",
      durationSec: 5,
      model: "m1",
      referenceHashes: undefined,
      generateAudio: undefined,
    });
    expect(legacy).toBe(explicit);
  });
});

describe("snapshotInputFingerprint", () => {
  it("returns null for null input", () => {
    expect(snapshotInputFingerprint(null, { prompt: "x", durationSec: 1, model: "m" })).toBeNull();
  });

  it("returns null for undefined input", () => {
    expect(
      snapshotInputFingerprint(undefined, { prompt: "x", durationSec: 1, model: "m" }),
    ).toBeNull();
  });

  it("extracts fingerprint from valid snapshot JSON", () => {
    const snapshotRef = frozenSnapshot({ prompt: "hello world" });
    const fp = snapshotInputFingerprint(snapshotRef, {
      prompt: "fallback",
      durationSec: 5,
      model: "m1",
    });
    expect(fp).toBeTruthy();
    expect(typeof fp).toBe("string");
    // 应与按快照提示词直接算出的指纹一致
    const direct = videoTrackInputFingerprint({
      prompt: "hello world",
      durationSec: 5,
      model: "m1",
      mode: "text",
      profileId: "profile-test",
      profileVersion: 1,
    });
    expect(fp).toBe(direct);
  });

  it("includes reference hashes from snapshot", () => {
    const snapshotRef = frozenSnapshot({
      prompt: "ref scene",
      durationSec: 3,
      mode: "reference",
      generateAudio: true,
      workflowHash: "workflow-a",
      references: [
        {
          materialId: "mat_a",
          contentHash: "hash_a",
          semanticRole: "identity",
          providerRole: "reference_image",
          order: 0,
        },
        {
          materialId: "mat_b",
          contentHash: "hash_b",
          semanticRole: "scene",
          providerRole: "reference_image",
          order: 1,
        },
      ],
    });
    const fp = snapshotInputFingerprint(snapshotRef, {
      prompt: "fallback",
      durationSec: 3,
      model: "m1",
    });
    const direct = videoTrackInputFingerprint({
      prompt: "ref scene",
      durationSec: 3,
      model: "m1",
      referenceHashes: ["hash_a", "hash_b"],
      generateAudio: true,
      mode: "reference",
      profileId: "profile-test",
      profileVersion: 1,
      workflowHash: "workflow-a",
    });
    expect(fp).toBe(direct);
  });

  it("returns null for malformed JSON", () => {
    expect(
      snapshotInputFingerprint("not-json", { prompt: "x", durationSec: 1, model: "m" }),
    ).toBeNull();
  });

  it("rejects a changed canonical body and ignores mutable location-like fallback text", () => {
    const snapshotRef = frozenSnapshot({
      mode: "reference",
      references: [
        {
          materialId: "mat_a",
          contentHash: "hash_a",
          semanticRole: "identity",
          providerRole: "reference_image",
          order: 0,
        },
      ],
    });
    const first = snapshotInputFingerprint(snapshotRef, {
      prompt: "C:\\signed\\asset.png?token=one",
      durationSec: 1,
      model: "m1",
    });
    const second = snapshotInputFingerprint(snapshotRef, {
      prompt: "https://cdn.test/asset.png?token=two",
      durationSec: 999,
      model: "m1",
    });
    expect(first).toBe(second);

    const changed = JSON.parse(snapshotRef) as GenerationSnapshot;
    changed.references[0] = { ...changed.references[0]!, contentHash: "hash_b" };
    expect(
      verifyFrozenVideoSnapshot(JSON.stringify(changed), {
        prompt: "",
        durationSec: 5,
        model: "m1",
      }),
    ).toEqual({ status: "snapshot_unverifiable" });
  });
});

describe("markVideoRemoteSubmitted with generationSnapshotRef", () => {
  it("stores generationSnapshotRef on the candidate", () => {
    const db = makeDb();
    const ts = now();
    seedProject(db, ts);
    seedTrack(db);
    db.insert(videoCandidates)
      .values({
        id: "cnd_snap_submit",
        projectId: "p1",
        trackId: "trk_1",
        state: "generating",
        durationSec: 5,
        createdAt: ts,
      })
      .run();

    const snapshotJson = JSON.stringify({
      snapshotId: "snap_sub_1",
      mode: "generate",
      planRef: { planId: "p1", revision: 1 },
      groupId: "g1",
      profileRef: { profileId: "pr1", profileVersion: 1 },
      adapter: "a@1",
      prompt: { stage: "creative_instruction", final: "hero runs" },
      parameters: {
        targetDurationMs: 5000,
        providerDurationSec: 5,
        generateAudio: false,
        frameCount: null,
      },
      references: [],
      canonicalHash: "ch_sub_1",
    });

    markVideoRemoteSubmitted(db, {
      candidateId: "cnd_snap_submit",
      taskId: "task_1",
      providerId: "generic-video",
      model: "default",
      remoteJobId: "remote_job_sub_1",
      inputFingerprint: videoTrackInputFingerprint({
        prompt: "hero runs",
        durationSec: 5,
        model: "default",
      }),
      generationSnapshotRef: snapshotJson,
    });

    const candidate = db
      .select()
      .from(videoCandidates)
      .where(eq(videoCandidates.id, "cnd_snap_submit"))
      .get();
    expect(candidate?.generationSnapshotRef).toBe(snapshotJson);
    expect(candidate?.remoteJobId).toBe("remote_job_sub_1");
  });
});

describe("markVideoRemoteUnknownReceipt", () => {
  it("marks candidate as blocked with unknown remote state", () => {
    const db = makeDb();
    const ts = now();
    seedProject(db, ts);
    seedTrack(db);
    db.insert(videoCandidates)
      .values({
        id: "cnd_unknown",
        projectId: "p1",
        trackId: "trk_1",
        state: "generating",
        durationSec: 5,
        createdAt: ts,
      })
      .run();

    markVideoRemoteUnknownReceipt(db, {
      candidateId: "cnd_unknown",
      reason: "No jobId returned",
    });

    const candidate = db
      .select()
      .from(videoCandidates)
      .where(eq(videoCandidates.id, "cnd_unknown"))
      .get();
    expect(candidate?.state).toBe("blocked");
    expect(candidate?.remoteState).toBe("unknown");
    expect(candidate?.recoveryState).toBe("blocked");
    expect(candidate?.errorReason).toBe("No jobId returned");
  });
});

/** 轮询 URL 固定；`poll` 按调用序号决定返回什么，`download` 决定下载响应。 */
function stubRemote(handlers: {
  poll: (call: number) => Response | Promise<Response>;
  download: (url: string) => Response | Promise<Response>;
}) {
  let polls = 0;
  const fetchMock = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.startsWith("https://video.test/v1/videos/tasks/")) return handlers.poll(++polls);
    return handlers.download(url);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, pollCount: () => polls };
}

function readCandidate(db: ReturnType<typeof makeDb>, id = "cnd_recover") {
  return db.select().from(videoCandidates).where(eq(videoCandidates.id, id)).get()!;
}

describe("video remote recovery: download failures and interruption window (D-1115)", () => {
  beforeEach(() => {
    probeMocks.execFile.mockReset().mockResolvedValue({ stdout: "0\n", stderr: "" });
    vi.mocked(settleRecoveredRequest).mockClear();
    storageRoot = mkdtempSync(join(tmpdir(), "mal-video-recovery-d1115-"));
    originalDataDir = process.env.MUVKA_DATA_DIR;
    process.env.MUVKA_DATA_DIR = storageRoot;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (originalDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
    else process.env.MUVKA_DATA_DIR = originalDataDir;
    rmSync(storageRoot, { recursive: true, force: true });
  });

  // docs/fixlog/2026-11-05-视频远端恢复下载失败无限重试.md
  it("regression: 远端结果下载 403 不落状态且每轮无限重试（2026-11-05）", async () => {
    const db = makeDb();
    const timestamp = now();
    seedProject(db, timestamp);
    seedTrack(db);
    seedRecoverableCandidate(db);
    stubRemote({
      poll: () => Response.json({ status: "succeeded", url: "https://cdn.test/same.mp4?sig=1" }),
      download: () => new Response("denied", { status: 403 }),
    });
    const result = await recoverVideoRemoteResults(db, { nowMs: timestamp });
    expect(result).toMatchObject({ checked: 1, blocked: 1, recovered: 0 });
    const row = readCandidate(db);
    expect(row.recoveryState).toBe("blocked");
    expect(row.linkRefreshCount).toBe(1);
    expect(row.recoverAfter).toBeGreaterThan(timestamp);
    expect(row.lastPolledAt).toBe(timestamp);
  });

  it("regression: 单个候选下载异常阻断同批其余候选（2026-11-05）", async () => {
    const db = makeDb();
    const timestamp = now();
    seedProject(db, timestamp);
    seedTrack(db);
    seedTrack(db, { id: "trk_2", order: 1 });
    seedRecoverableCandidate(db, { id: "cnd_first", remoteJobId: "remote_1" });
    seedRecoverableCandidate(db, { id: "cnd_second", trackId: "trk_2", remoteJobId: "remote_2" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/tasks/remote_1"))
          return Response.json({ status: "succeeded", url: "https://cdn.test/first.mp4" });
        if (url.endsWith("/tasks/remote_2"))
          return Response.json({ status: "succeeded", url: "https://cdn.test/second.mp4" });
        if (url === "https://cdn.test/first.mp4") return new Response("gone", { status: 404 });
        return new Response(Buffer.from("mp4"), { headers: { "content-type": "video/mp4" } });
      }),
    );
    const result = await recoverVideoRemoteResults(db, { nowMs: timestamp });
    expect(result).toMatchObject({ checked: 2, recovered: 1, blocked: 1 });
    expect(readCandidate(db, "cnd_second").state).toBe("succeeded");
    expect(readCandidate(db, "cnd_first").recoveryState).toBe("blocked");
  });

  it("expired link triggers one immediate requery; a fresh URL downloads and recovers", async () => {
    const db = makeDb();
    const timestamp = now();
    seedProject(db, timestamp);
    seedTrack(db);
    seedRecoverableCandidate(db, { linkRefreshCount: 2 });
    const remote = stubRemote({
      poll: (call) =>
        Response.json({
          status: "succeeded",
          url: call === 1 ? "https://cdn.test/old.mp4?sig=a" : "https://cdn.test/new.mp4?sig=b",
        }),
      download: (url) =>
        url.includes("old.mp4")
          ? new Response("expired", { status: 403 })
          : new Response(Buffer.from("mp4"), { headers: { "content-type": "video/mp4" } }),
    });
    const result = await recoverVideoRemoteResults(db, { nowMs: timestamp });
    expect(result).toMatchObject({ recovered: 1, blocked: 0 });
    expect(remote.pollCount()).toBe(2);
    expect(readCandidate(db)).toMatchObject({
      state: "succeeded",
      recoveryState: "recovered",
      linkRefreshCount: 0,
      recoveryFailingSince: null,
    });
  });

  it("same URL or repeated expiry reaches LINK_REFRESH_LIMIT → expired / remote_result_link_expired", async () => {
    const db = makeDb();
    const timestamp = now();
    seedProject(db, timestamp);
    seedTrack(db);
    seedRecoverableCandidate(db);
    stubRemote({
      poll: () => Response.json({ status: "succeeded", url: "https://cdn.test/same.mp4?sig=1" }),
      download: () => new Response("denied", { status: 403 }),
    });
    expect(LINK_REFRESH_LIMIT).toBe(3);
    let at = timestamp;
    for (let round = 1; round < LINK_REFRESH_LIMIT; round += 1) {
      await recoverVideoRemoteResults(db, { nowMs: at });
      const row = readCandidate(db);
      expect(row).toMatchObject({ linkRefreshCount: round, recoveryState: "blocked" });
      at = row.recoverAfter!;
    }
    const last = await recoverVideoRemoteResults(db, { nowMs: at });
    expect(last.failed).toBe(1);
    expect(readCandidate(db)).toMatchObject({
      state: "expired",
      remoteState: "expired",
      recoveryState: "ignored",
      errorReason: "remote_result_link_expired",
    });
    expect(vi.mocked(settleRecoveredRequest)).not.toHaveBeenCalled();
  });

  it("rejected download (other 4xx) is a final failed state without retry", async () => {
    const db = makeDb();
    const timestamp = now();
    seedProject(db, timestamp);
    seedTrack(db);
    seedRecoverableCandidate(db);
    stubRemote({
      poll: () => Response.json({ status: "succeeded", url: "https://cdn.test/x.mp4" }),
      download: () => new Response("teapot", { status: 418 }),
    });
    const result = await recoverVideoRemoteResults(db, { nowMs: timestamp });
    expect(result.failed).toBe(1);
    expect(readCandidate(db)).toMatchObject({
      state: "failed",
      recoveryState: "ignored",
      errorReason: "remote_result_unavailable",
    });
    expect(vi.mocked(settleRecoveredRequest)).not.toHaveBeenCalled();
  });

  it("跨源 302 重定向是终态失败：不再重查也不重试下载（D-1506）", async () => {
    const db = makeDb();
    const timestamp = now();
    seedProject(db, timestamp);
    seedTrack(db);
    seedRecoverableCandidate(db);
    let downloads = 0;
    stubRemote({
      poll: () => Response.json({ status: "succeeded", url: "https://cdn.test/x.mp4" }),
      download: () => {
        downloads += 1;
        return new Response(null, {
          status: 302,
          headers: { location: "https://other.test/collect" },
        });
      },
    });
    const result = await recoverVideoRemoteResults(db, { nowMs: timestamp });
    expect(result.failed).toBe(1);
    expect(downloads).toBe(1);
    expect(readCandidate(db)).toMatchObject({
      state: "failed",
      recoveryState: "ignored",
    });
    expect(vi.mocked(settleRecoveredRequest)).not.toHaveBeenCalled();
  });

  it("transient download failure blocks with backoff and starts the interruption window", async () => {
    const db = makeDb();
    const timestamp = now();
    seedProject(db, timestamp);
    seedTrack(db);
    seedRecoverableCandidate(db);
    stubRemote({
      poll: () => Response.json({ status: "succeeded", url: "https://cdn.test/x.mp4" }),
      download: () => new Response("busy", { status: 503 }),
    });
    const result = await recoverVideoRemoteResults(db, { nowMs: timestamp });
    expect(result.blocked).toBe(1);
    expect(readCandidate(db)).toMatchObject({
      recoveryState: "blocked",
      recoveryFailingSince: timestamp,
      recoverAfter: timestamp + interruptBackoffMs(0),
    });
  });

  it("interruptBackoffMs is 30s for the first 10 minutes and 5 minutes afterwards", () => {
    expect(interruptBackoffMs(0)).toBe(30_000);
    expect(interruptBackoffMs(10 * 60_000 - 1)).toBe(30_000);
    expect(interruptBackoffMs(10 * 60_000)).toBe(5 * 60_000);
    expect(RECOVERY_INTERRUPT_WINDOW_MS).toBe(6 * 3_600_000);
  });

  it("poll errors back off and become interrupted after the 6h window; interrupted rows are not scanned", async () => {
    const db = makeDb();
    const timestamp = now();
    seedProject(db, timestamp);
    seedTrack(db);
    seedRecoverableCandidate(db);
    const remote = stubRemote({
      poll: () => new Response("down", { status: 503 }),
      download: () => new Response("unused"),
    });
    await recoverVideoRemoteResults(db, { nowMs: timestamp });
    expect(readCandidate(db)).toMatchObject({
      recoveryState: "pending",
      recoveryFailingSince: timestamp,
      recoverAfter: timestamp + 30_000,
    });
    const later = timestamp + RECOVERY_INTERRUPT_WINDOW_MS;
    const result = await recoverVideoRemoteResults(db, { nowMs: later });
    expect(result.blocked).toBe(1);
    expect(readCandidate(db)).toMatchObject({
      recoveryState: "interrupted",
      errorReason: "remote_recovery_interrupted",
      state: "remote_pending",
    });
    const polls = remote.pollCount();
    const idle = await recoverVideoRemoteResults(db, { nowMs: later + 24 * 3_600_000 });
    expect(idle.checked).toBe(0);
    expect(remote.pollCount()).toBe(polls);
  });

  it("a successful running poll clears the failing window", async () => {
    const db = makeDb();
    const timestamp = now();
    seedProject(db, timestamp);
    seedTrack(db);
    seedRecoverableCandidate(db, { recoveryFailingSince: timestamp - 1000 });
    stubRemote({
      poll: () => Response.json({ status: "running" }),
      download: () => new Response("unused"),
    });
    await recoverVideoRemoteResults(db, { nowMs: timestamp });
    expect(readCandidate(db).recoveryFailingSince).toBeNull();
  });

  it("provider failure stays a final state with recoveryState ignored and no settlement call", async () => {
    const db = makeDb();
    const timestamp = now();
    seedProject(db, timestamp);
    seedTrack(db);
    seedRecoverableCandidate(db, { billingReference: "video:tsk_1:shot:0" });
    stubRemote({
      poll: () => Response.json({ status: "failed", error: "model refused" }),
      download: () => new Response("unused"),
    });
    const result = await recoverVideoRemoteResults(db, { nowMs: timestamp });
    expect(result.failed).toBe(1);
    expect(readCandidate(db)).toMatchObject({ state: "failed", recoveryState: "ignored" });
    expect(vi.mocked(settleRecoveredRequest)).not.toHaveBeenCalled();
  });
});

describe("video candidate recovery actions (D-1116)", () => {
  function seedInterrupted(db: ReturnType<typeof makeDb>) {
    const timestamp = now();
    seedProject(db, timestamp);
    seedTrack(db);
    seedRecoverableCandidate(db, {
      recoveryState: "interrupted",
      recoveryFailingSince: timestamp - 7 * 3_600_000,
      linkRefreshCount: 2,
      errorReason: "remote_recovery_interrupted",
      recoverAfter: null,
    });
    return timestamp;
  }

  it("recheck resets counters and schedules the candidate for now", () => {
    const db = makeDb();
    const timestamp = seedInterrupted(db);
    const candidate = recheckVideoCandidateRecovery(db, {
      projectId: "p1",
      candidateId: "cnd_recover",
      nowMs: timestamp,
    });
    expect(candidate).toMatchObject({
      recoveryState: "pending",
      recoverAfter: timestamp,
      recoveryFailingSince: null,
      linkRefreshCount: 0,
    });
  });

  it("abandon finalizes the candidate as failed / abandoned", () => {
    const db = makeDb();
    seedInterrupted(db);
    const candidate = abandonVideoCandidateRecovery(db, {
      projectId: "p1",
      candidateId: "cnd_recover",
    });
    expect(candidate).toMatchObject({
      state: "failed",
      recoveryState: "abandoned",
      errorReason: "remote_recovery_abandoned",
    });
  });

  it("rejects actions on a non-interrupted candidate and on foreign projects", () => {
    const db = makeDb();
    const timestamp = now();
    seedProject(db, timestamp);
    seedTrack(db);
    seedRecoverableCandidate(db);
    expect(() =>
      recheckVideoCandidateRecovery(db, { projectId: "p1", candidateId: "cnd_recover" }),
    ).toThrow("recovery_action_not_allowed");
    expect(() =>
      abandonVideoCandidateRecovery(db, { projectId: "p1", candidateId: "cnd_recover" }),
    ).toThrow("recovery_action_not_allowed");
    expect(() =>
      abandonVideoCandidateRecovery(db, { projectId: "other", candidateId: "cnd_recover" }),
    ).toThrow("candidate_not_found");
  });
});

describe("readVideoRemoteRecoveryView (task detail remoteRecovery)", () => {
  it("returns the latest candidate of the task with a stable error code, or null", () => {
    const db = makeDb();
    const timestamp = now();
    seedProject(db, timestamp);
    seedTrack(db);
    expect(readVideoRemoteRecoveryView(db, { projectId: "p1", taskId: "tsk_x" })).toBeNull();
    seedRecoverableCandidate(db, { id: "cnd_old", taskId: "tsk_x", createdAt: 1 });
    seedRecoverableCandidate(db, {
      id: "cnd_new",
      taskId: "tsk_x",
      recoveryState: "interrupted",
      errorReason: "remote_recovery_interrupted",
      createdAt: timestamp + 10,
    });
    expect(readVideoRemoteRecoveryView(db, { projectId: "p1", taskId: "tsk_x" })).toEqual({
      candidateId: "cnd_new",
      trackId: "trk_1",
      recoveryState: "interrupted",
      state: "remote_pending",
      errorCode: "remote_recovery_interrupted",
    });
    expect(readVideoRemoteRecoveryView(db, { projectId: "other", taskId: "tsk_x" })).toBeNull();
  });
});
