/**
 * 导出 worker（D-513）：只导出装配产物——集成片（`delivery_timeline`）与全片合集（`delivery_compilation`）。
 *
 * 规格：
 *   1. 目标限制：轨成片 / 宣发合成 / 草稿装配 / 已过期的成片都拒绝，错误码区分，且 ffmpeg 一次都没跑。
 *   2. 门禁：出厂门禁不是当前 pass（没有 run、fail、字节被换过）→ `export_delivery_gate_failed`。
 *   3. 成功：`-c copy` 导出 mp4（带 AI 标记元数据），并把同名外挂 srt 与署名清单复制到用户目录；
 *      文件名沿用 `exportFilename.ts`，剧集变量口径：序号 = 集号、风格 = `episode`、时长 = 时间线条目时长之和；合集序号 0、风格 `series`。
 *   4. 项目设了宣发用途时仍要求 AI 披露；没设（剧集项目）不要求。
 *   5. 同一任务重放得到同一结果。
 * fixture：内存库 + 临时 Data Root（成片、srt、署名都是占位文件）；ffmpeg 经 `runCommand` 注入。
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDb,
  deliveryTimelines,
  mediaCandidates,
  projects,
  resolveDataPath,
  runMigrations,
  scriptEpisodes,
  storyboards,
  tasks,
  toDataRef,
  users,
  videoTracks,
} from "@markartland/db";
import { TaskCenter } from "@markartland/tasks";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createOrReuseDeliveryGateRun,
  recordDeliveryGateResult,
  setDeliveryGateRunStatus,
} from "./dataObjects/deliveryGateCommands";
import {
  addCompilationMember,
  completeDeliveryCompilation,
  createDeliveryCompilation,
  markDeliveryCompilationRunning,
  startDeliveryCompilation,
} from "./deliveryCompilation";
import {
  completeDeliveryTimeline,
  markDeliveryTimelineRunning,
  previewDeliveryTimeline,
  startDeliveryTimeline,
} from "./deliveryTimeline";
import { clearFfmpegProbeCache } from "./ffmpeg";
import { mediaCandidateBodyHash } from "./mediaCandidates";
import { runExport } from "./workers";

const migrationsDirectory = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "packages",
  "db",
  "drizzle",
);
const dataRoot = mkdtempSync(join(tmpdir(), "export-worker-"));
const outputDirectory = join(dataRoot, "user-exports");
const previousDataRoot = process.env.MARKARTLAND_DATA_DIR;
beforeAll(() => {
  process.env.MARKARTLAND_DATA_DIR = dataRoot;
  mkdirSync(outputDirectory, { recursive: true });
});
afterAll(() => {
  if (previousDataRoot === undefined) delete process.env.MARKARTLAND_DATA_DIR;
  else process.env.MARKARTLAND_DATA_DIR = previousDataRoot;
  rmSync(dataRoot, { recursive: true, force: true });
});

type SeedOptions = {
  promoPurpose?: "ua_creative" | "social_short" | "official_trailer";
  draft?: boolean;
  gate?: "pass" | "fail" | "none";
  withSidecars?: boolean;
};

/**
 * 一集已装配成片：剧集 7、两条轨（各有分镜与已选中、门禁 pass 的轨成片）、真实预览 / 启动 / 完成的时间线
 * （两个条目共 15 s）、输出候选（含 srt / 署名）与出厂门禁 run。时间线走真实命令，所以读时过期判定与线上一致。
 */
function seed(options: SeedOptions = {}) {
  const db = createDb(":memory:");
  runMigrations(db, migrationsDirectory);
  db.insert(users)
    .values({ id: "usr_export", name: "Export User", passwordHash: "hash", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "project_export",
      userId: "usr_export",
      name: "Crystal Quest",
      promoPurpose: options.promoPurpose ?? "ua_creative",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(scriptEpisodes)
    .values({
      id: "ep_7",
      projectId: "project_export",
      episode: 7,
      name: "EP7",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  const items: Array<{
    scriptEpisodeId: string;
    videoTrackId: string;
    selectedCompositeId: string;
    inMs: number;
    outMs: number;
    gateRunIds: string[];
  }> = [];
  [5000, 10_000].forEach((outMs, order) => {
    const n = order + 1;
    db.insert(storyboards)
      .values({
        id: `sb_${n}`,
        projectId: "project_export",
        scriptEpisodeId: "ep_7",
        episode: 7,
        order: n,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(videoTracks)
      .values({
        id: `track_${n}`,
        projectId: "project_export",
        scriptEpisodeId: "ep_7",
        storyboardId: `sb_${n}`,
        order: n,
        aspectRatio: "9:16",
        selectedCandidateId: `master_${n}`,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(mediaCandidates)
      .values({
        id: `master_${n}`,
        projectId: "project_export",
        targetKind: "video_track",
        targetId: `track_${n}`,
        mediaKind: "video_composite",
        filePath: `storage/intermediate/master_${n}.mp4`,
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
    items.push({
      scriptEpisodeId: "ep_7",
      videoTrackId: `track_${n}`,
      selectedCompositeId: `master_${n}`,
      inMs: 0,
      outMs,
      gateRunIds: [gate.value.id],
    });
  });
  const previewed = previewDeliveryTimeline(db, context, {
    timelineKey: `ep:ep_7:9:16:zh:${options.draft ? "draft" : "final"}:abc`,
    aspectRatio: "9:16",
    locale: "zh",
    items,
  });
  if (!previewed.ok) throw new Error(previewed.message);
  const timeline = previewed.value.timeline;
  startDeliveryTimeline(db, context, timeline.id, "task_asm");
  markDeliveryTimelineRunning(db, context, timeline.id, "task_asm");
  const relative = `storage/final/project_export/episodes/7-ep_7/${timeline.id}.mp4`;
  const absolute = resolveDataPath(relative);
  mkdirSync(join(absolute, ".."), { recursive: true });
  writeFileSync(absolute, "assembled video");
  if (options.withSidecars !== false) {
    writeFileSync(absolute.replace(/\.mp4$/, ".srt"), "1\n00:00:00,300 --> 00:00:01,300\nhi\n");
    writeFileSync(
      absolute.replace(/\.mp4$/, ".sound-credits.txt"),
      "Sound credits\n\n- Rain: Alice\n",
    );
  }
  const filePath = toDataRef(absolute);
  db.insert(mediaCandidates)
    .values({
      id: "cand_out",
      projectId: "project_export",
      targetKind: "delivery_timeline",
      targetId: timeline.id,
      mediaKind: "video_composite",
      filePath,
      state: "succeeded",
      createdAt: 1,
    })
    .run();
  const completed = completeDeliveryTimeline(db, context, timeline.id, "task_asm", "cand_out");
  if (!completed.ok) throw new Error(completed.message);
  if (options.gate !== "none") {
    recordOutputGate(
      db,
      "cand_out",
      `${timeline.sourceFingerprint}:${mediaCandidateBodyHash({ filePath })}`,
      options.gate ?? "pass",
    );
  }
  return { db, timelineId: timeline.id, fingerprint: timeline.sourceFingerprint, filePath };
}

/** 经命令口建一个当前 pass 的出厂门禁 run（带一条检查结果）；`status` 非 pass 时只改 run 状态。 */
function recordOutputGate(
  db: ReturnType<typeof createDb>,
  candidateId: string,
  sourceFingerprint: string,
  status: "pass" | "fail" = "pass",
) {
  const run = createOrReuseDeliveryGateRun(db, context, {
    candidateKind: "media_candidate",
    candidateId,
    policyVersion: "2",
    sourceFingerprint,
  });
  if (!run.ok) throw new Error(run.message);
  recordDeliveryGateResult(db, context, run.value.id, {
    checkSource: "spec",
    checkId: "output-ready",
    status: status === "pass" ? "pass" : "fail",
    ruleSource: "test",
  });
  setDeliveryGateRunStatus(db, context, run.value.id, status);
}

const context = {
  projectId: "project_export",
  actor: "system" as const,
  source: "task" as const,
  operationId: "export-test",
};

function createExportTask(db: ReturnType<typeof createDb>, payload: Record<string, unknown>) {
  return new TaskCenter(db).create({
    projectId: "project_export",
    type: "export",
    relatedObject: { kind: "media_candidate", id: String(payload.candidateId) },
    payload,
    maxRetries: 0,
  });
}

const basePayload = { candidateId: "cand_out", outputDirectory, locale: "zh" };

function recorder() {
  const calls: Array<{ command: string; args: string[] }> = [];
  return {
    calls,
    runCommand: async (command: string, args: string[]) => {
      calls.push({ command, args });
      return { stdout: `${command} version 7.0` };
    },
    exportCall: () =>
      calls.find(({ command, args }) => command === "ffmpeg" && !args.includes("-version")),
  };
}

describe("export worker（装配产物）", () => {
  beforeEach(() => {
    clearFfmpegProbeCache();
    // 每个用例一个干净的导出目录：成片同名时导出会顺延 _2。
    rmSync(outputDirectory, { recursive: true, force: true });
    mkdirSync(outputDirectory, { recursive: true });
  });

  it.each([
    ["出厂门禁 fail", { gate: "fail" as const }],
    ["没有出厂门禁 run", { gate: "none" as const }],
  ])(
    "B-513-export-target：%s → export_delivery_gate_failed，ffmpeg 一次都没跑",
    async (_label, options) => {
      const { db } = seed(options);
      const task = createExportTask(db, basePayload);
      const spy = recorder();

      await expect(
        runExport(db, task, new AbortController().signal, { runCommand: spy.runCommand }),
      ).rejects.toMatchObject({ code: "export_delivery_gate_failed" });

      expect(spy.calls).toEqual([]);
    },
  );

  it("草稿装配的成片拒绝导出", async () => {
    const { db } = seed({ draft: true });
    const task = createExportTask(db, basePayload);
    const spy = recorder();

    await expect(
      runExport(db, task, new AbortController().signal, { runCommand: spy.runCommand }),
    ).rejects.toMatchObject({ code: "export_candidate_draft" });
    expect(spy.calls).toEqual([]);
  });

  it("B-513-name-collision：同一候选连续导出两次，第二次顺延 _2，不覆盖第一次的成片与外挂文件", async () => {
    const { db } = seed();
    const spy = recorder();

    await runExport(db, createExportTask(db, basePayload), new AbortController().signal, {
      runCommand: spy.runCommand,
    });
    await runExport(db, createExportTask(db, basePayload), new AbortController().signal, {
      runCommand: spy.runCommand,
    });

    const outputs = spy.calls
      .filter(({ command, args }) => command === "ffmpeg" && !args.includes("-version"))
      .map(({ args }) => args[args.length - 1]);
    expect(outputs).toEqual([
      join(outputDirectory, "Crystal_Quest_007_episode_15s_9x16.mp4"),
      join(outputDirectory, "Crystal_Quest_007_episode_15s_9x16_2.mp4"),
    ]);
  });

  it("轨成片（video_track 的 video_composite）不是导出目标", async () => {
    const { db } = seed();
    const task = createExportTask(db, { ...basePayload, candidateId: "master_1" });
    const spy = recorder();

    await expect(
      runExport(db, task, new AbortController().signal, { runCommand: spy.runCommand }),
    ).rejects.toMatchObject({ code: "export_candidate_not_exportable" });
    expect(spy.calls).toEqual([]);
  });

  it("成片依据的输入变了（轨改过）：时间线读时过期，export_candidate_stale", async () => {
    const { db } = seed();
    db.update(videoTracks).set({ updatedAt: 2 }).where(eq(videoTracks.id, "track_1")).run();
    const task = createExportTask(db, basePayload);
    const spy = recorder();

    await expect(
      runExport(db, task, new AbortController().signal, { runCommand: spy.runCommand }),
    ).rejects.toMatchObject({ code: "export_candidate_stale" });
    expect(spy.calls).toEqual([]);
  });

  it("导出集成片：-c copy、导出元数据标记、文件名用集号与时间线时长，并复制外挂 srt 与署名", async () => {
    const { db } = seed();
    const task = createExportTask(db, basePayload);
    const spy = recorder();

    await runExport(db, task, new AbortController().signal, { runCommand: spy.runCommand });

    const fileName = "Crystal_Quest_007_episode_15s_9x16.mp4";
    expect(spy.exportCall()?.args).toEqual(
      expect.arrayContaining(["-c", "copy", "ai_generated=false", join(outputDirectory, fileName)]),
    );
    expect(
      readFileSync(join(outputDirectory, fileName.replace(/\.mp4$/, ".srt")), "utf8"),
    ).toContain("hi");
    expect(
      existsSync(join(outputDirectory, fileName.replace(/\.mp4$/, ".sound-credits.txt"))),
    ).toBe(true);
    expect(db.select().from(tasks).where(eq(tasks.id, task.id)).get()?.payload).toMatchObject({
      exportResult: {
        candidateId: "cand_out",
        fileName,
        outputPath: join(outputDirectory, fileName),
      },
    });
  });

  it("项目设了宣发用途（官方预告）仍要求 AI 披露", async () => {
    const { db } = seed({ promoPurpose: "official_trailer" });
    const task = createExportTask(db, basePayload);
    const spy = recorder();

    await expect(
      runExport(db, task, new AbortController().signal, { runCommand: spy.runCommand }),
    ).rejects.toMatchObject({ code: "export_ai_disclosure_required" });
    expect(spy.calls).toEqual([]);
  });

  it("导出全片合集：序号 0、风格 series、时长 = 各集之和", async () => {
    const { db, timelineId, filePath: episodePath } = seed();
    const created = createDeliveryCompilation(db, context, {
      compilationKey: "series",
      aspectRatio: "9:16",
      locale: "zh",
    });
    if (!created.ok) throw new Error(created.message);
    const compilationId = created.value.compilation.id;
    const added = addCompilationMember(db, context, compilationId, {
      scriptEpisodeId: "ep_7",
      timelineId,
    });
    if (!added.ok) throw new Error(added.message);
    expect(episodePath).toBeTruthy();
    startDeliveryCompilation(db, context, compilationId, "task_series");
    markDeliveryCompilationRunning(db, context, compilationId, "task_series");
    const seriesAbsolute = resolveDataPath(
      `storage/final/project_export/series/${compilationId}.mp4`,
    );
    mkdirSync(join(seriesAbsolute, ".."), { recursive: true });
    writeFileSync(seriesAbsolute, "series video");
    const done = completeDeliveryCompilation(
      db,
      context,
      compilationId,
      "task_series",
      toDataRef(seriesAbsolute),
    );
    if (!done.ok) throw new Error(done.message);
    const outputId = done.value.compilation.outputCandidateId ?? "";
    recordOutputGate(
      db,
      outputId,
      `${done.value.compilation.sourceFingerprint}:${mediaCandidateBodyHash({ filePath: toDataRef(seriesAbsolute) })}`,
    );
    const task = createExportTask(db, { ...basePayload, candidateId: outputId });
    const spy = recorder();

    await runExport(db, task, new AbortController().signal, { runCommand: spy.runCommand });

    expect(spy.exportCall()?.args.at(-1)).toBe(
      join(outputDirectory, "Crystal_Quest_000_series_15s_9x16.mp4"),
    );
  });

  it("同一任务重放得到同一结果", async () => {
    const { db } = seed();
    const task = createExportTask(db, basePayload);
    const spy = recorder();

    await runExport(db, task, new AbortController().signal, { runCommand: spy.runCommand });
    const first = db.select().from(tasks).where(eq(tasks.id, task.id)).get()?.payload.exportResult;
    clearFfmpegProbeCache();
    // 重放时任务中心重新读行：此时 payload 已带上次的 exportResult。
    const replayed = db.select().from(tasks).where(eq(tasks.id, task.id)).get();
    if (!replayed) throw new Error("task row missing");
    await runExport(db, replayed, new AbortController().signal, { runCommand: spy.runCommand });
    const second = db.select().from(tasks).where(eq(tasks.id, task.id)).get()?.payload.exportResult;

    expect(second).toEqual(first);
  });

  // 回归记录：docs/fixlog/2026-10-16-漫剧全流程故障修复.md。
  it("regression: 导出取消传递信号并清理本次未交付文件（2026-10-16）", async () => {
    const { db } = seed();
    const task = createExportTask(db, basePayload);
    const controller = new AbortController();
    let forwardedSignal: AbortSignal | undefined;
    const runCommand = async (
      _command: string,
      args: string[],
      options?: { signal?: AbortSignal },
    ) => {
      if (args.includes("-version")) return { stdout: "ffmpeg version 7.0" };
      forwardedSignal = options?.signal;
      writeFileSync(args.at(-1) as string, "partial video");
      controller.abort();
      throw new DOMException("cancelled", "AbortError");
    };

    await expect(runExport(db, task, controller.signal, { runCommand })).rejects.toThrow();
    expect(forwardedSignal).toBe(controller.signal);
    expect(readdirSync(outputDirectory)).toEqual([]);
    expect(
      db.select().from(tasks).where(eq(tasks.id, task.id)).get()?.payload.exportResult,
    ).toBeUndefined();
  });

  it("regression: 导出编码失败清理半成品并保留既有用户文件（2026-10-16）", async () => {
    const { db } = seed();
    const existingPath = join(outputDirectory, "Crystal_Quest_007_episode_15s_9x16.mp4");
    writeFileSync(existingPath, "user original");
    const task = createExportTask(db, basePayload);
    const runCommand = async (_command: string, args: string[]) => {
      if (args.includes("-version")) return { stdout: "ffmpeg version 7.0" };
      writeFileSync(args.at(-1) as string, "partial video");
      throw new Error("encoder_failed");
    };

    await expect(runExport(db, task, new AbortController().signal, { runCommand })).rejects.toThrow(
      "encoder_failed",
    );
    expect(readdirSync(outputDirectory)).toEqual(["Crystal_Quest_007_episode_15s_9x16.mp4"]);
    expect(readFileSync(existingPath, "utf8")).toBe("user original");
    expect(
      db.select().from(tasks).where(eq(tasks.id, task.id)).get()?.payload.exportResult,
    ).toBeUndefined();
  });
});
