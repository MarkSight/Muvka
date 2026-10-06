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
} from "@markartland/db";
import {
  type GenerationMode,
  type GenerationSnapshot,
  computeSnapshotCanonicalHash,
  now,
} from "@markartland/shared";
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
import {
  markVideoRemoteSubmitted,
  markVideoRemoteUnknownReceipt,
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
    originalDataDir = process.env.MARKARTLAND_DATA_DIR;
    process.env.MARKARTLAND_DATA_DIR = storageRoot;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (originalDataDir === undefined) delete process.env.MARKARTLAND_DATA_DIR;
    else process.env.MARKARTLAND_DATA_DIR = originalDataDir;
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
