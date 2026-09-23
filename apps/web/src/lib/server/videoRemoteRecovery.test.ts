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

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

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
    // Track prompt differs from what was submitted — simulates user editing
    // prompt after submission. Recovery must use the snapshot ref, not the
    // current track prompt.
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
    // Recovery identity comes from the frozen request, but selection still
    // belongs to the post-generation quality gate.
    const track = db.select().from(videoTracks).where(eq(videoTracks.id, "trk_1")).get();
    expect(track?.selectedCandidateId).toBeNull();
  });

  it("recovery uses frozen reference hashes even when current track inputs change", async () => {
    const db = makeDb();
    const timestamp = now();
    seedProject(db, timestamp);
    // Track has no reference materials in its params, but the candidate was
    // submitted with a reference. Recovery reads the snapshot ref (which has
    // the references) and matches the candidate fingerprint.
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
    // The snapshot remains authoritative even though current track params do
    // not carry those references; recovery never auto-selects.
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
    // Should match a direct fingerprint with the snapshot's prompt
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
