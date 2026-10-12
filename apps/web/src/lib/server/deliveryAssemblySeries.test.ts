/**
 * 全片合集装配 worker（D-510 / D-511，series 变体）。
 *
 * 规格：
 *   1. 一次 concat 把各集已出厂成片接成合集：输出写 `final/<项目>/series/` 并以 data ref 入库，合集 `succeeded`，
 *      产物候选 `delivery_compilation`；随后对合集跑出厂门禁。
 *   2. 字幕：各集外挂 srt 按各集在合集上的起点平移（第二集 = 第一集时长 + 0.5 s 黑场）后合并；署名清单合并去重。
 *   3. 响度：整体偏离 −14 LUFS 超过 1 LU 才补一次静态增益并复测；复测真峰值高于 −1.0 dBTP → `series_true_peak_exceeded`，
 *      合集落 failed；任务级失败 `retry: false`。
 *   4. 成员出厂门禁不是当前 pass / 成员是草稿：合成前失败，合集落 failed。
 *   5. 取消：ffmpeg 被中止 → 合集 `cancelled`，半成品与外挂文件全部清理。
 * 替身：ffmpeg 执行器与媒体探测（按调用顺序给响度）、出厂门禁评估器；库、迁移、合集状态机都是真实的。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDb,
  deliveryCompilations,
  deliveryGateRuns,
  deliveryTimelines,
  mediaCandidates,
  projects,
  resolveDataPath,
  runMigrations,
  scriptEpisodes,
  toDataRef,
  users,
} from "@markartland/db";
import type { TaskRow } from "@markartland/tasks";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  addCompilationMember,
  createDeliveryCompilation,
  startDeliveryCompilation,
} from "./deliveryCompilation";
import type { evaluateAndRecordDeliveryGate } from "./deliveryGateEvaluator";
import { FfmpegAbortedError } from "./ffmpeg";

const dataRoot = mkdtempSync(join(tmpdir(), "delivery-series-"));
const previousDataRoot = process.env.MARKARTLAND_DATA_DIR;
beforeAll(() => {
  process.env.MARKARTLAND_DATA_DIR = dataRoot;
});
afterAll(() => {
  if (previousDataRoot === undefined) delete process.env.MARKARTLAND_DATA_DIR;
  else process.env.MARKARTLAND_DATA_DIR = previousDataRoot;
  rmSync(dataRoot, { recursive: true, force: true });
});

import { runDeliveryAssembly } from "./deliveryAssembly";

const migrations = join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle");
const context = {
  projectId: "prj_1",
  actor: "user" as const,
  source: "api" as const,
  operationId: "op",
};

function seed(options: { draft?: boolean } = {}) {
  const db = createDb(":memory:");
  runMigrations(db, migrations);
  db.insert(users)
    .values({ id: "usr_1", name: "U", passwordHash: "x", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "P", createdAt: 1, updatedAt: 1 })
    .run();
  const episodes: { id: string; timelineId: string }[] = [];
  for (const n of [1, 2]) {
    const id = `e${n}`;
    const timelineId = `tl_${id}`;
    const candidateId = `cand_${id}`;
    const relative = `storage/final/prj_1/episodes/${n}-${id}/${timelineId}.mp4`;
    const absolute = resolveDataPath(relative);
    mkdirSync(join(absolute, ".."), { recursive: true });
    writeFileSync(absolute, `episode ${n} video`);
    writeFileSync(
      absolute.replace(/\.mp4$/, ".srt"),
      `1\n00:00:00,300 --> 00:00:01,300\n第${n}集台词\n`,
    );
    writeFileSync(
      absolute.replace(/\.mp4$/, ".sound-credits.txt"),
      "Sound credits\n\n- Rain: Alice, CC BY 4.0\n",
    );
    db.insert(scriptEpisodes)
      .values({ id, projectId: "prj_1", episode: n, name: `EP${n}`, createdAt: 1, updatedAt: 1 })
      .run();
    db.insert(mediaCandidates)
      .values({
        id: candidateId,
        projectId: "prj_1",
        targetKind: "delivery_timeline",
        targetId: timelineId,
        mediaKind: "video_composite",
        filePath: toDataRef(absolute),
        state: "succeeded",
        createdAt: 1,
      })
      .run();
    db.insert(deliveryTimelines)
      .values({
        id: timelineId,
        projectId: "prj_1",
        timelineKey: `ep:${id}:9:16:zh:${options.draft && n === 2 ? "draft" : "final"}:abc`,
        sourceFingerprint: `fp_${id}`,
        aspectRatio: "9:16",
        locale: "zh",
        status: "succeeded",
        outputCandidateId: candidateId,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(deliveryGateRuns)
      .values({
        id: `gate_${id}`,
        projectId: "prj_1",
        candidateKind: "media_candidate",
        candidateId,
        policyVersion: "2",
        sourceFingerprint: `fp_${id}`,
        status: "pass",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    episodes.push({ id, timelineId });
  }
  return { db, episodes };
}

function startedCompilation(seeded: ReturnType<typeof seed>) {
  const { db, episodes } = seeded;
  const created = createDeliveryCompilation(db, context, {
    compilationKey: "series:9:16:zh",
    aspectRatio: "9:16",
    locale: "zh",
  });
  if (!created.ok) throw new Error(created.message);
  const compilationId = created.value.compilation.id;
  for (const episode of episodes) {
    const added = addCompilationMember(db, context, compilationId, {
      scriptEpisodeId: episode.id,
      timelineId: episode.timelineId,
    });
    if (!added.ok) throw new Error(added.message);
  }
  const started = startDeliveryCompilation(db, context, compilationId, "task_series");
  return { compilationId, started };
}

const seriesTask = (compilationId: string): TaskRow =>
  ({
    id: "task_series",
    projectId: "prj_1",
    type: "delivery_assembly",
    state: "running",
    payload: {
      scope: "series",
      compilationId,
      aspect: "9:16",
      locale: "zh",
      sourceFingerprint: "unused",
    },
    relatedObject: { kind: "project", id: "prj_1" },
  }) as unknown as TaskRow;

/** 探测替身：视频 10 s；带 measureLoudness 的调用按序给响度。 */
function fakeProbe(loudness: Array<{ lufs: number; tp: number }>) {
  let measured = 0;
  return vi.fn(async (input: { mediaPath: string; measureLoudness?: boolean }) => {
    const reading = input.measureLoudness ? (loudness[measured++] ?? loudness.at(-1)) : undefined;
    return {
      status: "available",
      cached: false,
      facts: {
        durationSec: 10,
        audio: {
          present: true,
          loudness: { integratedLufs: reading?.lufs ?? null, truePeak: reading?.tp ?? null },
        },
      },
    };
  }) as unknown as typeof import("./deliveryMediaProbe").probeDeliveryMedia;
}

function fakeRunner() {
  const calls: string[][] = [];
  return {
    calls,
    run: vi.fn(async (args: string[]) => {
      calls.push(args);
      writeFileSync(args[args.length - 1] as string, "series video");
    }),
  };
}

const passGate = vi.fn(async () => ({
  ok: true,
})) as unknown as typeof evaluateAndRecordDeliveryGate;

describe("delivery_assembly series 变体", () => {
  it("一次 concat 成合集：静态增益、字幕平移合并、data ref 入库、出厂门禁", async () => {
    const seeded = seed();
    const { compilationId } = startedCompilation(seeded);
    const runner = fakeRunner();

    await runDeliveryAssembly(seeded.db, seriesTask(compilationId), new AbortController().signal, {
      runFfmpeg: runner.run,
      probe: fakeProbe([
        { lufs: -15.6, tp: -3 },
        { lufs: -14.0, tp: -2.5 },
      ]),
      evaluateGate: passGate,
    });

    // 第二遍带 +1.6 dB 静态增益（B-511-gain）。
    expect(runner.calls).toHaveLength(2);
    expect(runner.calls[1]?.join(" ")).toContain("volume=1.600dB");
    const row = seeded.db
      .select()
      .from(deliveryCompilations)
      .where(eq(deliveryCompilations.id, compilationId))
      .get();
    expect(row?.status).toBe("succeeded");
    const output = seeded.db
      .select()
      .from(mediaCandidates)
      .where(eq(mediaCandidates.id, row?.outputCandidateId ?? ""))
      .get();
    expect(output).toMatchObject({
      targetKind: "delivery_compilation",
      mediaKind: "video_composite",
    });
    const outputPath = resolveDataPath(output?.filePath ?? "");
    expect(output?.filePath?.includes(":")).toBe(false);
    expect(existsSync(outputPath)).toBe(true);
    // B-510-srt-offset：第二集 cue 平移 = 第一集时长 10 s + 0.5 s 黑场。
    expect(readFileSync(outputPath.replace(/\.mp4$/, ".srt"), "utf8")).toBe(
      "1\n00:00:00,300 --> 00:00:01,300\n第1集台词\n\n2\n00:00:10,800 --> 00:00:11,800\n第2集台词\n",
    );
    expect(readFileSync(outputPath.replace(/\.mp4$/, ".sound-credits.txt"), "utf8")).toBe(
      "Sound credits\n\n- Rain: Alice, CC BY 4.0\n",
    );
    expect(passGate).toHaveBeenCalled();
  });

  it("响度已在 ±1 LU 内：不补增益，只跑一遍", async () => {
    const seeded = seed();
    const { compilationId } = startedCompilation(seeded);
    const runner = fakeRunner();

    await runDeliveryAssembly(seeded.db, seriesTask(compilationId), new AbortController().signal, {
      runFfmpeg: runner.run,
      probe: fakeProbe([{ lufs: -14.3, tp: -3 }]),
      evaluateGate: passGate,
    });

    expect(runner.calls).toHaveLength(1);
  });

  it("B-511-tp：复测真峰值高于 −1.0 dBTP → series_true_peak_exceeded，合集 failed，无半成品", async () => {
    const seeded = seed();
    const { compilationId } = startedCompilation(seeded);
    const runner = fakeRunner();

    await expect(
      runDeliveryAssembly(seeded.db, seriesTask(compilationId), new AbortController().signal, {
        runFfmpeg: runner.run,
        probe: fakeProbe([{ lufs: -14.2, tp: -0.2 }]),
        evaluateGate: passGate,
      }),
    ).rejects.toMatchObject({ code: "series_true_peak_exceeded", retry: { retry: false } });

    const row = seeded.db.select().from(deliveryCompilations).get();
    expect(row).toMatchObject({ status: "failed", errorCode: "series_true_peak_exceeded" });
    const series = resolveDataPath(`storage/final/prj_1/series/${compilationId}`);
    expect(existsSync(`${series}.mp4`)).toBe(false);
    expect(existsSync(`${series}.srt`)).toBe(false);
  });

  it("排队期间某集出厂门禁变了：合集读时过期，worker 合成前拒绝，ffmpeg 一次都没跑", async () => {
    const seeded = seed();
    const { compilationId, started } = startedCompilation(seeded);
    expect(started.ok).toBe(true);
    seeded.db
      .update(deliveryGateRuns)
      .set({ status: "fail" })
      .where(eq(deliveryGateRuns.id, "gate_e2"))
      .run();
    const runner = fakeRunner();

    await expect(
      runDeliveryAssembly(seeded.db, seriesTask(compilationId), new AbortController().signal, {
        runFfmpeg: runner.run,
        probe: fakeProbe([]),
        evaluateGate: passGate,
      }),
    ).rejects.toThrow("compilation_not_runnable");

    expect(runner.calls).toHaveLength(0);
  });

  it("取消：ffmpeg 被中止 → 合集 cancelled，半成品与外挂文件清理", async () => {
    const seeded = seed();
    const { compilationId } = startedCompilation(seeded);
    const controller = new AbortController();
    const runner = {
      run: vi.fn(async (args: string[]) => {
        writeFileSync(args[args.length - 1] as string, "partial");
        controller.abort();
        throw new FfmpegAbortedError();
      }),
    };

    await expect(
      runDeliveryAssembly(seeded.db, seriesTask(compilationId), controller.signal, {
        runFfmpeg: runner.run,
        probe: fakeProbe([]),
        evaluateGate: passGate,
      }),
    ).rejects.toMatchObject({ code: "compilation_cancelled" });

    expect(seeded.db.select().from(deliveryCompilations).get()?.status).toBe("cancelled");
    const series = resolveDataPath(`storage/final/prj_1/series/${compilationId}`);
    expect(existsSync(`${series}.srt`)).toBe(false);
    expect(existsSync(`${series}.${"task_series"}.pass1.tmp.mp4`)).toBe(false);
  });
});
