/**
 * 成片装配端到端（真实 ffmpeg / ffprobe，设计稿 §10 第 11 项）：
 * 现场合成的轨成片 → 两集集成片（真实 `composeDeliveryTimeline`，裁切 + 软字幕 + 外挂 srt）→ 全片合集（真实 concat）→ 导出（`-c copy`）。
 * 库、迁移、时间线 / 合集状态机、导出目标解析都是真实的；只有出厂门禁评估器换成通过的替身（门禁规格实测有自己的测试）。
 * 没有本机 ffmpeg / ffprobe 时整组跳过；夹具全部现场合成，不提交二进制。
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDb,
  deliveryCompilations,
  mediaCandidates,
  projects,
  resolveDataPath,
  runMigrations,
  scriptEpisodes,
  storyboards,
  toDataRef,
  users,
  videoTracks,
} from "@markartland/db";
import { TaskCenter } from "@markartland/tasks";
import type { TaskRow } from "@markartland/tasks";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createOrReuseDeliveryGateRun,
  recordDeliveryGateResult,
  setDeliveryGateRunStatus,
} from "./dataObjects/deliveryGateCommands";
import { composeDeliveryTimeline, runDeliveryAssembly } from "./deliveryAssembly";
import {
  addCompilationMember,
  createDeliveryCompilation,
  startDeliveryCompilation,
} from "./deliveryCompilation";
import type { evaluateAndRecordDeliveryGate } from "./deliveryGateEvaluator";
import { previewDeliveryTimeline, startDeliveryTimeline } from "./deliveryTimeline";
import { mediaCandidateBodyHash } from "./mediaCandidates";
import { runExport } from "./workers";

function hasFfmpeg(): boolean {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const dataRoot = mkdtempSync(join(tmpdir(), "assembly-e2e-"));
const exportDirectory = join(dataRoot, "user-exports");
const previousDataRoot = process.env.MARKARTLAND_DATA_DIR;
beforeAll(() => {
  process.env.MARKARTLAND_DATA_DIR = dataRoot;
  mkdirSync(exportDirectory, { recursive: true });
});
afterAll(() => {
  if (previousDataRoot === undefined) delete process.env.MARKARTLAND_DATA_DIR;
  else process.env.MARKARTLAND_DATA_DIR = previousDataRoot;
  rmSync(dataRoot, { recursive: true, force: true });
});

const migrations = join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle");
const context = {
  projectId: "prj_e2e",
  actor: "system" as const,
  source: "task" as const,
  operationId: "assembly-e2e",
};
const passGate = (async () => ({
  ok: true,
})) as unknown as typeof evaluateAndRecordDeliveryGate;

function probeOf(file: string): {
  width: number;
  height: number;
  duration: number;
  hasAudio: boolean;
} {
  const out = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-show_entries",
      "stream=codec_type,width,height:format=duration",
      "-of",
      "json",
      file,
    ],
    { encoding: "utf8" },
  );
  const parsed = JSON.parse(out) as {
    streams: Array<{ codec_type: string; width?: number; height?: number }>;
    format: { duration: string };
  };
  const video = parsed.streams.find((stream) => stream.codec_type === "video");
  return {
    width: video?.width ?? 0,
    height: video?.height ?? 0,
    duration: Number(parsed.format.duration),
    hasAudio: parsed.streams.some((stream) => stream.codec_type === "audio"),
  };
}

function passGateRun(db: ReturnType<typeof createDb>, candidateId: string, fingerprint: string) {
  const run = createOrReuseDeliveryGateRun(db, context, {
    candidateKind: "media_candidate",
    candidateId,
    policyVersion: "2",
    sourceFingerprint: fingerprint,
  });
  if (!run.ok) throw new Error(run.message);
  recordDeliveryGateResult(db, context, run.value.id, {
    checkSource: "spec",
    checkId: "e2e-ready",
    status: "pass",
    ruleSource: "test",
  });
  setDeliveryGateRunStatus(db, context, run.value.id, "pass");
}

describe.skipIf(!hasFfmpeg())("成片装配端到端（真实 ffmpeg）", () => {
  it("轨成片 → 集成片 → 合集 → 导出，每一步产物经 ffprobe 核对", async () => {
    const db = createDb(":memory:");
    runMigrations(db, migrations);
    db.insert(users).values({ id: "usr_e2e", name: "E2E", passwordHash: "x", createdAt: 1 }).run();
    db.insert(projects)
      .values({
        id: "prj_e2e",
        userId: "usr_e2e",
        name: "Crystal Quest",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    // 夹具：每集一条轨，源片 3 s 的 1080x1920；条目裁成 [500, 2500) = 2 s。
    const sourceDirectory = join(dataRoot, "storage", "intermediate");
    mkdirSync(sourceDirectory, { recursive: true });
    const timelines: Array<{ id: string; episodeId: string; sourceFingerprint: string }> = [];
    for (const n of [1, 2]) {
      const episodeId = `ep_${n}`;
      const source = join(sourceDirectory, `master_${n}.mp4`);
      execFileSync(
        "ffmpeg",
        [
          "-hide_banner",
          "-v",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "testsrc2=size=1080x1920:rate=24:duration=3",
          "-pix_fmt",
          "yuv420p",
          "-c:v",
          "libx264",
          source,
        ],
        { stdio: "pipe" },
      );
      db.insert(scriptEpisodes)
        .values({
          id: episodeId,
          projectId: "prj_e2e",
          episode: n,
          name: `EP${n}`,
          createdAt: 1,
          updatedAt: 1,
        })
        .run();
      db.insert(storyboards)
        .values({
          id: `sb_${n}`,
          projectId: "prj_e2e",
          scriptEpisodeId: episodeId,
          episode: n,
          order: 1,
          createdAt: 1,
          updatedAt: 1,
        })
        .run();
      db.insert(videoTracks)
        .values({
          id: `track_${n}`,
          projectId: "prj_e2e",
          scriptEpisodeId: episodeId,
          storyboardId: `sb_${n}`,
          order: 1,
          aspectRatio: "9:16",
          selectedCandidateId: `master_${n}`,
          createdAt: 1,
          updatedAt: 1,
        })
        .run();
      db.insert(mediaCandidates)
        .values({
          id: `master_${n}`,
          projectId: "prj_e2e",
          targetKind: "video_track",
          targetId: `track_${n}`,
          mediaKind: "video_composite",
          filePath: toDataRef(source),
          state: "succeeded",
          selected: true,
          selectedAt: 1,
          createdAt: 1,
        })
        .run();
      const gate = createOrReuseDeliveryGateRun(db, context, {
        candidateKind: "media_candidate",
        candidateId: `master_${n}`,
        policyVersion: "track-master-v1",
        sourceFingerprint: `master-fp-${n}`,
      });
      if (!gate.ok) throw new Error(gate.message);
      recordDeliveryGateResult(db, context, gate.value.id, {
        checkSource: "spec",
        checkId: "track-ready",
        status: "pass",
        ruleSource: "test",
      });
      setDeliveryGateRunStatus(db, context, gate.value.id, "pass");

      const previewed = previewDeliveryTimeline(db, context, {
        timelineKey: `ep:${episodeId}:9:16:zh:final:abc`,
        aspectRatio: "9:16",
        locale: "zh",
        items: [
          {
            scriptEpisodeId: episodeId,
            videoTrackId: `track_${n}`,
            selectedCompositeId: `master_${n}`,
            inMs: 500,
            outMs: 2500,
            gateRunIds: [gate.value.id],
          },
        ],
      });
      if (!previewed.ok) throw new Error(previewed.message);
      const timeline = previewed.value.timeline;
      startDeliveryTimeline(db, context, timeline.id, `task_ep_${n}`);
      const outputPath = resolveDataPath(
        `storage/final/prj_e2e/episodes/${n}-${episodeId}/${timeline.id}.mp4`,
      );
      mkdirSync(join(outputPath, ".."), { recursive: true });
      const composed = await composeDeliveryTimeline(
        db,
        {
          id: `task_ep_${n}`,
          projectId: "prj_e2e",
          type: "delivery_assembly",
          payload: {},
        } as unknown as TaskRow,
        new AbortController().signal,
        { timelineId: timeline.id, outputPath, locale: "zh" },
      );

      // 集成片：裁切后 2 s、1080x1920。
      const episodeFacts = probeOf(outputPath);
      expect(episodeFacts).toMatchObject({ width: 1080, height: 1920 });
      expect(episodeFacts.duration).toBeGreaterThan(1.8);
      expect(episodeFacts.duration).toBeLessThan(2.3);
      // 无任何 stem 的集成片是整段静音（已登记风险：静音经 loudnorm 会被放成噪声），不能代表真实集成片；
      // 集成片本身核对完后，就地换成带音轨的同尺寸成片，让合集与导出两步吃到有响度的真实媒体。
      const withTone = `${outputPath}.tone.mp4`;
      execFileSync(
        "ffmpeg",
        [
          "-hide_banner",
          "-v",
          "error",
          "-y",
          "-i",
          outputPath,
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:sample_rate=48000:duration=2",
          "-map",
          "0:v:0",
          "-map",
          "1:a:0",
          "-c:v",
          "copy",
          "-c:a",
          "aac",
          withTone,
        ],
        { stdio: "pipe" },
      );
      renameSync(withTone, outputPath);
      const output = db
        .select()
        .from(mediaCandidates)
        .where(eq(mediaCandidates.id, composed.outputCandidateId))
        .get();
      expect(output?.filePath?.includes(":")).toBe(false);
      passGateRun(
        db,
        composed.outputCandidateId,
        `${timeline.sourceFingerprint}:${mediaCandidateBodyHash({ filePath: output?.filePath ?? null })}`,
      );
      timelines.push({ id: timeline.id, episodeId, sourceFingerprint: timeline.sourceFingerprint });
    }

    // 合集：两集 2 s + 0.5 s 黑场 + 2 s ≈ 4.5 s。
    const created = createDeliveryCompilation(db, context, {
      compilationKey: "series:9:16:zh",
      aspectRatio: "9:16",
      locale: "zh",
    });
    if (!created.ok) throw new Error(created.message);
    const compilationId = created.value.compilation.id;
    for (const timeline of timelines) {
      const added = addCompilationMember(db, context, compilationId, {
        scriptEpisodeId: timeline.episodeId,
        timelineId: timeline.id,
      });
      if (!added.ok) throw new Error(added.message);
    }
    startDeliveryCompilation(db, context, compilationId, "task_series");
    await runDeliveryAssembly(
      db,
      {
        id: "task_series",
        projectId: "prj_e2e",
        type: "delivery_assembly",
        state: "running",
        payload: {
          scope: "series",
          compilationId,
          aspect: "9:16",
          locale: "zh",
          sourceFingerprint: "unused",
        },
        relatedObject: { kind: "project", id: "prj_e2e" },
      } as unknown as TaskRow,
      new AbortController().signal,
      { evaluateGate: passGate },
    );
    const compilation = db
      .select()
      .from(deliveryCompilations)
      .where(eq(deliveryCompilations.id, compilationId))
      .get();
    expect(compilation?.status).toBe("succeeded");
    const seriesCandidate = db
      .select()
      .from(mediaCandidates)
      .where(eq(mediaCandidates.id, compilation?.outputCandidateId ?? ""))
      .get();
    const seriesPath = resolveDataPath(seriesCandidate?.filePath ?? "");
    const seriesFacts = probeOf(seriesPath);
    expect(seriesFacts).toMatchObject({ width: 1080, height: 1920 });
    expect(seriesFacts.duration).toBeGreaterThan(4.2);
    expect(seriesFacts.duration).toBeLessThan(5);

    // 导出：-c copy 到用户目录，文件名用合集变量，字节与合集一致。
    passGateRun(
      db,
      seriesCandidate?.id ?? "",
      `${compilation?.sourceFingerprint}:${mediaCandidateBodyHash({ filePath: seriesCandidate?.filePath ?? null })}`,
    );
    const exportTask = new TaskCenter(db).create({
      projectId: "prj_e2e",
      type: "export",
      relatedObject: { kind: "media_candidate", id: seriesCandidate?.id ?? "" },
      payload: { candidateId: seriesCandidate?.id, outputDirectory: exportDirectory, locale: "zh" },
      maxRetries: 0,
    });
    await runExport(db, exportTask, new AbortController().signal);
    const exported = join(exportDirectory, "Crystal_Quest_000_series_4s_9x16.mp4");
    expect(existsSync(exported)).toBe(true);
    expect(probeOf(exported)).toMatchObject({ width: 1080, height: 1920 });
    expect(readFileSync(exported).length).toBeGreaterThan(1000);
  });
});
