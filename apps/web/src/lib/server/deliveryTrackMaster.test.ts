import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deliveryGateResults,
  deliveryGateRuns,
  mediaCandidates,
  videoCandidates,
  videoTracks,
} from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  KIT_EPISODE_ID,
  KIT_PROJECT_ID,
  addTrack,
  makeAssemblyDb,
} from "./__fixtures__/deliveryAssemblyKit";
import { clearDeliveryMediaProbeCache } from "./deliveryMediaProbe";
import {
  type TrackMasterDeps,
  deriveTrackMaster,
  mapSourceGateEvidence,
} from "./deliveryTrackMaster";
import { FfmpegAbortedError, type FfmpegCommandRunner } from "./ffmpeg";

const previousDataDir = process.env.MARKARTLAND_DATA_DIR;
let root = "";

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "track-master-"));
  process.env.MARKARTLAND_DATA_DIR = root;
});
afterAll(() => {
  if (previousDataDir === undefined) {
    Reflect.deleteProperty(process.env, "MARKARTLAND_DATA_DIR");
  } else {
    process.env.MARKARTLAND_DATA_DIR = previousDataDir;
  }
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => clearDeliveryMediaProbeCache());

/** 把源视频字节放进 Data Root（候选 data ref 为 `storage/videos/<id>.mp4`）。 */
function putSource(candidateId: string, body = "source-bytes") {
  mkdirSync(join(root, "storage", "videos"), { recursive: true });
  writeFileSync(join(root, "storage", "videos", `${candidateId}.mp4`), body);
}

/** 合格轨成片的 ffprobe 输出：1080×1920、24 fps、h264、yuv420p、SAR 1:1，可选带音轨。 */
function masterProbeJson(withAudio = false) {
  return JSON.stringify({
    format: { format_name: "mov,mp4", duration: "3" },
    streams: [
      {
        index: 0,
        codec_type: "video",
        codec_name: "h264",
        width: 1080,
        height: 1920,
        pix_fmt: "yuv420p",
        avg_frame_rate: "24/1",
        sample_aspect_ratio: "1:1",
      },
      ...(withAudio
        ? [{ index: 1, codec_type: "audio", codec_name: "aac", channels: 2, sample_rate: "48000" }]
        : []),
    ],
  });
}

interface Harness {
  deps: TrackMasterDeps;
  ffmpegCalls: string[][];
}

function harness(
  override: {
    gate?: "pass" | "manual" | "manual_reject" | "fail" | "stale" | "unavailable" | "legacy";
    source?: { width: number; height: number; fps: number } | null;
    withAudio?: boolean;
    ffmpeg?: "ok" | "fail" | "abort";
  } = {},
): Harness {
  const { gate = "pass", source = { width: 768, height: 1344, fps: 24 }, ffmpeg = "ok" } = override;
  const ffmpegCalls: string[][] = [];
  const gateProbe: FfmpegCommandRunner = async () => ({
    stdout: masterProbeJson(override.withAudio),
    stderr: "",
  });
  const deps: TrackMasterDeps = {
    gateEvidence: () => ({
      status:
        gate === "legacy" ? "legacy_unverifiable" : gate === "manual_reject" ? "manual" : gate,
      stale: gate === "stale",
      runId: gate === "legacy" ? null : "src_run",
      manual:
        gate === "manual"
          ? { decision: "approve", reviewerId: "u_rev", reason: "reviewed" }
          : gate === "manual_reject"
            ? { decision: "reject", reviewerId: "u_rev", reason: "no" }
            : null,
    }),
    probeSource: async () => source,
    runFfmpeg: async (args) => {
      ffmpegCalls.push(args);
      if (ffmpeg === "abort") {
        writeFileSync(args[args.length - 1] as string, "partial");
        throw new FfmpegAbortedError();
      }
      if (ffmpeg === "fail") throw new Error("ffmpeg exploded");
      writeFileSync(args[args.length - 1] as string, "master-bytes");
    },
    gateProbe: { runCommand: gateProbe },
  };
  return { deps, ffmpegCalls };
}

const input = (trackId = "trk_1", aspect: "9:16" | "16:9" = "9:16") => ({
  projectId: KIT_PROJECT_ID,
  trackId,
  aspect,
});

describe("mapSourceGateEvidence（D-502 / U-1）", () => {
  const base = { stale: false, runId: "r1" };
  it("源 pass → pass（依据 gate_pass，带源 run id）", () => {
    expect(mapSourceGateEvidence({ ...base, status: "pass", manual: null })).toMatchObject({
      status: "pass",
      actual: { basis: "gate_pass", sourceRunId: "r1" },
    });
  });

  it("U-1：源人工批准 → pass，actual 保留审核人与理由", () => {
    const mapped = mapSourceGateEvidence({
      ...base,
      status: "manual",
      manual: { decision: "approve", reviewerId: "u9", reason: "ok" },
    });
    expect(mapped).toMatchObject({
      status: "pass",
      actual: {
        basis: "manual_gate_decision",
        sourceRunId: "r1",
        reviewerId: "u9",
        reason: "ok",
      },
    });
  });

  it("人工否决 / fail / stale → fail；warn / unavailable / legacy → unchecked", () => {
    expect(
      mapSourceGateEvidence({
        ...base,
        status: "manual",
        manual: { decision: "reject", reviewerId: "u", reason: "r" },
      }).status,
    ).toBe("fail");
    expect(mapSourceGateEvidence({ ...base, status: "fail", manual: null }).status).toBe("fail");
    expect(
      mapSourceGateEvidence({ stale: true, runId: "r1", status: "pass", manual: null }).status,
    ).toBe("fail");
    for (const status of ["warn", "unavailable", "legacy_unverifiable"]) {
      expect(mapSourceGateEvidence({ ...base, status, manual: null }).status).toBe("unchecked");
    }
  });
});

describe("deriveTrackMaster（D-501 / D-502）", () => {
  it("B-501-derive：生成 1080×1920 轨成片候选，data ref、快照含源 id 与字节哈希，门 pass 后被选中", async () => {
    const db = makeAssemblyDb();
    addTrack(db, 1);
    putSource("vc_1");
    const { deps, ffmpegCalls } = harness();
    const result = await deriveTrackMaster(db, input(), deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result).toMatchObject({ reused: false, selected: true, gateStatus: "pass" });
    expect(ffmpegCalls).toHaveLength(1);
    expect(ffmpegCalls[0]).toContain("-an");

    const row = db
      .select()
      .from(mediaCandidates)
      .where(eq(mediaCandidates.id, result.candidateId))
      .get();
    expect(row).toMatchObject({
      targetKind: "video_track",
      targetId: "trk_1",
      mediaKind: "video_composite",
      state: "succeeded",
      selected: true,
    });
    // 库里存 data ref：相对、正斜杠、位于 intermediate 分类，不含宿主绝对路径。
    expect(row?.filePath).toMatch(/^storage\/intermediate\/track-master\//);
    expect(row?.filePath).not.toContain(root.replace(/\\/g, "/"));
    expect(existsSync(join(root, ...(row?.filePath as string).split("/")))).toBe(true);
    const snapshot = JSON.parse(row?.generationSnapshotRef as string);
    expect(snapshot).toMatchObject({
      kind: "track_master",
      sourceVideoCandidateId: "vc_1",
      profileId: "track-master-portrait",
      frame: { w: 1080, h: 1920 },
      fps: 24,
      sourceFps: 24,
      upscale: true,
    });
    expect(snapshot.sourceBodyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row?.inputFingerprint).toBe(snapshot.canonicalHash);
  });

  it("源短边已达画框短边时 snapshot.upscale 为 false", async () => {
    const db = makeAssemblyDb();
    addTrack(db, 1);
    putSource("vc_1");
    const { deps } = harness({ source: { width: 1080, height: 1920, fps: 25 } });
    const result = await deriveTrackMaster(db, input(), deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const row = db
      .select()
      .from(mediaCandidates)
      .where(eq(mediaCandidates.id, result.candidateId))
      .get();
    expect(JSON.parse(row?.generationSnapshotRef as string)).toMatchObject({
      upscale: false,
      sourceFps: 25,
    });
  });

  it("B-501-reuse：同源同配方二次衍生复用同一候选，不再调 ffmpeg", async () => {
    const db = makeAssemblyDb();
    addTrack(db, 1);
    putSource("vc_1");
    const { deps, ffmpegCalls } = harness();
    const first = await deriveTrackMaster(db, input(), deps);
    const second = await deriveTrackMaster(db, input(), deps);
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.candidateId).toBe(first.candidateId);
    expect(second.reused).toBe(true);
    expect(second.selected).toBe(true);
    expect(ffmpegCalls).toHaveLength(1);
    expect(db.select().from(mediaCandidates).all()).toHaveLength(1);
  });

  it("B-501-source-changed：轨改选另一视频候选 → 新轨成片被选中，旧的取消选中但保留", async () => {
    const db = makeAssemblyDb();
    addTrack(db, 1);
    putSource("vc_1");
    putSource("vc_2", "other-source");
    const { deps } = harness();
    const first = await deriveTrackMaster(db, input(), deps);
    db.insert(videoCandidates)
      .values({
        id: "vc_2",
        trackId: "trk_1",
        projectId: KIT_PROJECT_ID,
        filePath: "storage/videos/vc_2.mp4",
        state: "succeeded",
        durationSec: 3,
        createdAt: 2,
      } as never)
      .run();
    db.update(videoTracks)
      .set({ selectedCandidateId: "vc_2" })
      .where(eq(videoTracks.id, "trk_1"))
      .run();
    const second = await deriveTrackMaster(db, input(), deps);
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.candidateId).not.toBe(first.candidateId);
    const rows = db.select().from(mediaCandidates).all();
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.selected).map((r) => r.id)).toEqual([second.candidateId]);
  });

  it("只取消同轨「轨成片」的选中，不碰宣发写的无快照 video_composite", async () => {
    const db = makeAssemblyDb();
    addTrack(db, 1);
    putSource("vc_1");
    db.insert(mediaCandidates)
      .values({
        id: "promo",
        projectId: KIT_PROJECT_ID,
        targetKind: "video_track",
        targetId: "trk_1",
        mediaKind: "video_composite",
        filePath: "storage/videos/promo.mp4",
        state: "succeeded",
        selected: true,
        selectedAt: 1,
        createdAt: 1,
      })
      .run();
    const { deps } = harness();
    await deriveTrackMaster(db, input(), deps);
    const promo = db.select().from(mediaCandidates).where(eq(mediaCandidates.id, "promo")).get();
    expect(promo?.selected).toBe(true);
  });

  it("B-502-pass：门 run 为 pass，没有六个视觉占位项，源采用检查为 quality_evidence/source.selection", async () => {
    const db = makeAssemblyDb();
    addTrack(db, 1);
    putSource("vc_1");
    const { deps } = harness();
    const result = await deriveTrackMaster(db, input(), deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const run = db
      .select()
      .from(deliveryGateRuns)
      .where(eq(deliveryGateRuns.id, result.gateRunId as string))
      .get();
    expect(run).toMatchObject({
      candidateId: result.candidateId,
      candidateKind: "media_candidate",
      policyVersion: "track-master-v1",
      status: "pass",
    });
    const results = db
      .select()
      .from(deliveryGateResults)
      .where(eq(deliveryGateResults.gateRunId, result.gateRunId as string))
      .all();
    expect(results.filter((r) => r.checkSource === "visual")).toEqual([]);
    expect(
      results.find((r) => r.checkSource === "quality_evidence" && r.checkId === "source.selection"),
    ).toMatchObject({ status: "pass" });
  });

  it("B-502-manual（U-1）：源人工批准 → 门 pass，审核人与理由写进 source.selection", async () => {
    const db = makeAssemblyDb();
    addTrack(db, 1);
    putSource("vc_1");
    const { deps } = harness({ gate: "manual" });
    const result = await deriveTrackMaster(db, input(), deps);
    expect(result.ok && result.gateStatus).toBe("pass");
    if (!result.ok) return;
    const row = db
      .select()
      .from(deliveryGateResults)
      .where(
        and(
          eq(deliveryGateResults.gateRunId, result.gateRunId as string),
          eq(deliveryGateResults.checkId, "source.selection"),
        ),
      )
      .get();
    expect(JSON.stringify(row)).toContain("manual_gate_decision");
    expect(JSON.stringify(row)).toContain("u_rev");
    expect(JSON.stringify(row)).toContain("reviewed");
  });

  it("B-502-legacy：源为无快照旧候选 → 门 unchecked，轨成片不被选中（不放宽）", async () => {
    const db = makeAssemblyDb();
    addTrack(db, 1);
    putSource("vc_1");
    const { deps } = harness({ gate: "legacy" });
    const result = await deriveTrackMaster(db, input(), deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.gateStatus).toBe("unchecked");
    expect(result.selected).toBe(false);
    const row = db
      .select()
      .from(mediaCandidates)
      .where(eq(mediaCandidates.id, result.candidateId))
      .get();
    expect(row?.selected).toBe(false);
  });

  it("源门 fail / 人工否决 / 陈旧 → 门 fail，不选中", async () => {
    for (const gate of ["fail", "manual_reject", "stale"] as const) {
      const db = makeAssemblyDb();
      addTrack(db, 1);
      putSource("vc_1");
      const result = await deriveTrackMaster(db, input(), harness({ gate }).deps);
      expect(result.ok && result.gateStatus, gate).toBe("fail");
      expect(result.ok && result.selected, gate).toBe(false);
    }
  });

  it("B-502-audio-present：产物探到音轨 → audio.absent fail → 门 fail，不选中", async () => {
    const db = makeAssemblyDb();
    addTrack(db, 1);
    putSource("vc_1");
    const result = await deriveTrackMaster(db, input(), harness({ withAudio: true }).deps);
    expect(result.ok && result.gateStatus).toBe("fail");
    expect(result.ok && result.selected).toBe(false);
  });

  it("新轨成片门没过时，旧的（过期源的）轨成片也被取消选中，避免继续被时间线引用", async () => {
    const db = makeAssemblyDb();
    addTrack(db, 1);
    putSource("vc_1");
    putSource("vc_2", "other");
    const first = await deriveTrackMaster(db, input(), harness().deps);
    db.insert(videoCandidates)
      .values({
        id: "vc_2",
        trackId: "trk_1",
        projectId: KIT_PROJECT_ID,
        filePath: "storage/videos/vc_2.mp4",
        state: "succeeded",
        durationSec: 3,
        createdAt: 2,
      } as never)
      .run();
    db.update(videoTracks)
      .set({ selectedCandidateId: "vc_2" })
      .where(eq(videoTracks.id, "trk_1"))
      .run();
    const second = await deriveTrackMaster(db, input(), harness({ gate: "legacy" }).deps);
    expect(first.ok && second.ok).toBe(true);
    expect(
      db
        .select()
        .from(mediaCandidates)
        .all()
        .filter((r) => r.selected),
    ).toEqual([]);
  });

  it("B-504-mismatch：源 1:1 请求 9:16 → aspect_mismatch，不调 ffmpeg、不建候选", async () => {
    const db = makeAssemblyDb();
    addTrack(db, 1);
    putSource("vc_1");
    const { deps, ffmpegCalls } = harness({ source: { width: 1000, height: 1000, fps: 24 } });
    const result = await deriveTrackMaster(db, input(), deps);
    expect(result).toMatchObject({ ok: false, code: "aspect_mismatch" });
    expect(ffmpegCalls).toEqual([]);
    expect(db.select().from(mediaCandidates).all()).toEqual([]);
  });

  it("H3 768×1344（偏离 9:16 约 1.56%）在 2% 容差内可衍生", async () => {
    const db = makeAssemblyDb();
    addTrack(db, 1);
    putSource("vc_1");
    const result = await deriveTrackMaster(db, input(), harness().deps);
    expect(result.ok).toBe(true);
  });

  it("没有已选视频 / 源字节读不到 / 探测不到尺寸 → 明确失败码", async () => {
    const db = makeAssemblyDb();
    addTrack(db, 1, { selected: false });
    expect(await deriveTrackMaster(db, input(), harness().deps)).toMatchObject({
      ok: false,
      code: "no_selected_video",
    });
    rmSync(join(root, "storage", "videos", "vc_1.mp4"), { force: true });
    const db2 = makeAssemblyDb();
    addTrack(db2, 1);
    expect(await deriveTrackMaster(db2, input(), harness().deps)).toMatchObject({
      ok: false,
      code: "source_unverifiable",
    });
    const db3 = makeAssemblyDb();
    addTrack(db3, 1);
    putSource("vc_1");
    expect(await deriveTrackMaster(db3, input(), harness({ source: null }).deps)).toMatchObject({
      ok: false,
      code: "source_unverifiable",
    });
  });

  it("ffmpeg 失败：返回 track_master_failed，不建候选，也不留 .tmp", async () => {
    const db = makeAssemblyDb();
    addTrack(db, 1);
    putSource("vc_1");
    const result = await deriveTrackMaster(db, input(), harness({ ffmpeg: "fail" }).deps);
    expect(result).toMatchObject({ ok: false, code: "track_master_failed" });
    expect(db.select().from(mediaCandidates).all()).toEqual([]);
    expect(leftoverTemps()).toEqual([]);
  });

  it("取消：FfmpegAbortedError 原样抛出，半成品被删除，不建候选", async () => {
    const db = makeAssemblyDb();
    addTrack(db, 1);
    putSource("vc_1");
    await expect(
      deriveTrackMaster(db, input(), harness({ ffmpeg: "abort" }).deps),
    ).rejects.toBeInstanceOf(FfmpegAbortedError);
    expect(db.select().from(mediaCandidates).all()).toEqual([]);
    expect(leftoverTemps()).toEqual([]);
  });

  it("不属于该项目的轨 → no_selected_video（不泄露别项目的轨）", async () => {
    const db = makeAssemblyDb();
    addTrack(db, 1);
    putSource("vc_1");
    expect(
      await deriveTrackMaster(db, { ...input(), projectId: "other" }, harness().deps),
    ).toMatchObject({ ok: false, code: "no_selected_video" });
  });
});

function leftoverTemps(): string[] {
  const dir = join(root, "storage", "intermediate", "track-master");
  if (!existsSync(dir)) return [];
  const found: string[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.includes(".tmp")) found.push(full);
    }
  };
  walk(dir);
  return found;
}

function hasFfmpeg(): boolean {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!hasFfmpeg())("轨成片端到端（真实 ffmpeg）", () => {
  it("768×1344 / 25 fps 带音轨的源 → 1080×1920 / 24 fps 无音轨轨成片 → 门 pass → 时间线接受它", async () => {
    const db = makeAssemblyDb();
    addTrack(db, 1);
    mkdirSync(join(root, "storage", "videos"), { recursive: true });
    const sourcePath = join(root, "storage", "videos", "vc_1.mp4");
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=s=768x1344:r=25:d=1",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=1",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-shortest",
        sourcePath,
      ],
      { stdio: "ignore" },
    );
    const { deps } = harness();
    // 只替换门证据（源门的真实取证需要完整生成快照）；探测、ffmpeg、轨成片门禁全部走真实实现。
    const result = await deriveTrackMaster(db, input(), { gateEvidence: deps.gateEvidence });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result).toMatchObject({ selected: true, gateStatus: "pass", reused: false });

    const row = db
      .select()
      .from(mediaCandidates)
      .where(eq(mediaCandidates.id, result.candidateId))
      .get();
    const outputPath = join(root, ...(row?.filePath as string).split("/"));
    const probe = JSON.parse(
      execFileSync(
        "ffprobe",
        ["-v", "error", "-print_format", "json", "-show_streams", outputPath],
        { encoding: "utf8" },
      ),
    );
    const video = probe.streams.find((s: { codec_type: string }) => s.codec_type === "video");
    expect(video).toMatchObject({
      width: 1080,
      height: 1920,
      codec_name: "h264",
      pix_fmt: "yuv420p",
    });
    expect(video.avg_frame_rate).toBe("24/1");
    expect(probe.streams.some((s: { codec_type: string }) => s.codec_type === "audio")).toBe(false);

    // 时间线约束：已选中、succeeded、有文件、且存在对它当前 pass 的门 run。
    const { previewDeliveryTimeline } = await import("./deliveryTimeline");
    const preview = previewDeliveryTimeline(
      db,
      {
        projectId: KIT_PROJECT_ID,
        actor: "system",
        source: "task",
        operationId: "track-master-e2e",
      },
      {
        timelineKey: "ep:e2e",
        aspectRatio: "9:16",
        locale: "zh-CN",
        items: [
          {
            scriptEpisodeId: KIT_EPISODE_ID,
            videoTrackId: "trk_1",
            selectedCompositeId: result.candidateId,
            inMs: 0,
            outMs: 1000,
            transition: {},
            audio: {},
            subtitle: {},
            overlay: {},
            gateRunIds: [result.gateRunId as string],
          },
        ],
      },
    );
    expect(preview.ok).toBe(true);
  });
});
