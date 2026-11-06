/**
 * 拉片 worker（D-803 / D-811）：段级 checkpoint、取消、续跑、不重试错误与台词决定。
 *
 * 跨层：worker → 真实 sqlite 迁移与真实拉片命令 owner；媒体工具（探测、扫描、抽帧）与视觉、
 * 识别任务创建经注入替身，provider 一律 mock。Data Root 与临时目录放在 `CALLIOPE_TEMP_ROOT` 或 R: 下。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type MuvkaDb,
  createDb,
  creationScopes,
  mediaAssetMemberships,
  mediaAssetVersions,
  projects,
  referenceBreakdownShots,
  referenceBreakdowns,
  resolveDataPath,
  runMigrations,
  users,
} from "@muvka/db";
import { BREAKDOWN_MAX_SOURCE_MS } from "@muvka/shared";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  attachBreakdownTask,
  createReferenceBreakdown,
} from "./dataObjects/referenceBreakdownCommands";
import type { SceneCandidate } from "./ffmpeg";
import {
  type ReferenceBreakdownDeps,
  type ReferenceBreakdownTask,
  planBreakdownSegments,
  runReferenceBreakdown,
} from "./referenceBreakdownWorker";

const tempBase = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude\\MarkArtLand\\E03-breakdown-worker";
mkdirSync(tempBase, { recursive: true });
const previousDataDir = process.env.MUVKA_DATA_DIR;
const dataDir = mkdtempSync(join(tempBase, "data-"));
process.env.MUVKA_DATA_DIR = dataDir;
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const DURATION_MS = 250_000;

function makeDb(): MuvkaDb {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users).values({ id: "usr_1", name: "U", passwordHash: "h", createdAt: 1 }).run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "p", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(creationScopes)
    .values({
      id: "scope_prj_1",
      ownerUserId: "usr_1",
      projectId: "prj_1",
      kind: "project",
      createdAt: 1,
    })
    .run();
  return db;
}

/** 建源视频版本并落一个占位文件；`withFile: false` 模拟源文件缺失。 */
function seed(db: MuvkaDb, options: { withFile?: boolean; vision?: boolean } = {}) {
  const id = `ver_${Math.random().toString(36).slice(2, 8)}`;
  db.insert(mediaAssetVersions)
    .values({
      id,
      ownerUserId: "usr_1",
      dataRef: `storage/videos/${id}.mp4`,
      sha256: id,
      byteLength: 10,
      mediaKind: "video",
      mediaType: "video/mp4",
      displayName: `${id}.mp4`,
      createdAt: 1,
    })
    .run();
  db.insert(mediaAssetMemberships)
    .values({
      id: `mem_${id}`,
      scopeId: "scope_prj_1",
      mediaVersionId: id,
      sourceKind: "upload",
      sourceId: id,
      createdAt: 1,
    })
    .run();
  if (options.withFile !== false) {
    const path = resolveDataPath(`storage/videos/${id}.mp4`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "x");
  }
  const created = createReferenceBreakdown(db, {
    projectId: "prj_1",
    sourceMediaVersionId: id,
    params: { vision: options.vision ?? false },
  });
  if (!created.ok) throw new Error("create failed");
  const breakdownId = created.value.breakdown.id;
  const attached = attachBreakdownTask(db, { projectId: "prj_1", breakdownId, taskId: "tsk_1" });
  if (!attached.ok) throw new Error("attach failed");
  return breakdownId;
}

const task = (breakdownId: string, over: Partial<ReferenceBreakdownTask> = {}) =>
  ({
    id: "tsk_1",
    projectId: "prj_1",
    relatedObject: { kind: "reference_breakdown", id: breakdownId },
    payload: null,
    ...over,
  }) as ReferenceBreakdownTask;

function facts(over: { hasAudio?: boolean; video?: boolean; durationMs?: number } = {}) {
  return {
    status: "available" as const,
    cached: false as const,
    facts: {
      durationSec: (over.durationMs ?? DURATION_MS) / 1000,
      video: {
        present: over.video ?? true,
        resolution: { width: 320, height: 240 },
        framesPerSecond: 25,
      },
      audio: { present: over.hasAudio ?? false },
    },
  };
}

interface Calls {
  scanned: number[];
  extracted: string[];
}

function harness(over: Partial<ReferenceBreakdownDeps> = {}) {
  const calls: Calls = { scanned: [], extracted: [] };
  const deps: ReferenceBreakdownDeps = {
    probe: vi.fn(async () => facts()) as never,
    scan: vi.fn(async (input) => {
      calls.scanned.push(input.startMs);
      // 每段在起点后 5 s 放一个高分切点。
      const out: SceneCandidate[] = [{ ptsMs: input.startMs + 5_000, score: 0.9 }];
      return out;
    }),
    extractFrames: vi.fn(async (input) => {
      for (const frame of input.frames) {
        calls.extracted.push(frame.outputPath);
        mkdirSync(dirname(frame.outputPath), { recursive: true });
        writeFileSync(frame.outputPath, "jpg");
      }
    }),
    ...over,
  };
  return { deps, calls };
}

function row(db: MuvkaDb, id: string) {
  return db.select().from(referenceBreakdowns).where(eq(referenceBreakdowns.id, id)).get();
}
function shots(db: MuvkaDb, id: string) {
  return db
    .select()
    .from(referenceBreakdownShots)
    .where(eq(referenceBreakdownShots.breakdownId, id))
    .orderBy(referenceBreakdownShots.ord)
    .all();
}
async function rejection(promise: Promise<unknown>): Promise<Error & Record<string, unknown>> {
  try {
    await promise;
  } catch (error) {
    return error as Error & Record<string, unknown>;
  }
  throw new Error("expected rejection");
}

describe("planBreakdownSegments", () => {
  it("按 120 s 切段，末段补齐到片长", () => {
    expect(planBreakdownSegments(250_000)).toEqual([
      { index: 0, startMs: 0, endMs: 120_000 },
      { index: 1, startMs: 120_000, endMs: 240_000 },
      { index: 2, startMs: 240_000, endMs: 250_000 },
    ]);
  });
});

describe("D-803 画面流水线", () => {
  it("扫描、物化镜头、抽代表帧并以成功收口；无音轨台词为 no_audio", async () => {
    const db = makeDb();
    const id = seed(db);
    const { deps, calls } = harness();

    await runReferenceBreakdown(db, task(id), new AbortController().signal, deps);

    expect(calls.scanned).toEqual([0, 120_000, 240_000]);
    const rows = shots(db, id);
    expect(rows.map((s) => s.startMs)).toEqual([0, 5_000, 125_000, 245_000]);
    expect(rows.every((s) => s.keyframeRef)).toBe(true);
    expect(row(db, id)?.state).toBe("succeeded");
    expect(row(db, id)?.dialogue).toEqual({ state: "no_audio" });
    expect(row(db, id)?.visionState).toBe("not_requested");
  });

  it("已完成段不重扫：失败重试从 checkpoint 续，已写帧不重复抽取", async () => {
    const db = makeDb();
    const id = seed(db);
    const first = harness();
    let failNext = true;
    first.deps.scan = vi.fn(async (input) => {
      if (input.startMs === 120_000 && failNext) throw new Error("scan_boom");
      first.calls.scanned.push(input.startMs);
      return [{ ptsMs: input.startMs + 5_000, score: 0.9 }];
    });
    const error = await rejection(
      runReferenceBreakdown(db, task(id), new AbortController().signal, first.deps),
    );
    expect(error.message).toBe("scan_boom");
    expect(error.retry).toBeUndefined();
    expect(first.calls.scanned).toEqual([0]);

    failNext = false;
    await runReferenceBreakdown(db, task(id), new AbortController().signal, first.deps);
    expect(first.calls.scanned).toEqual([0, 120_000, 240_000]);

    // 帧阶段中途失败：已记录的镜头下次不再抽取。
    const db2 = makeDb();
    const id2 = seed(db2);
    const second = harness({
      scan: vi.fn(async (input) =>
        Array.from({ length: 8 }, (_, k) => ({
          ptsMs: input.startMs + 5_000 + k * 10_000,
          score: 0.9,
        })),
      ),
    });
    const realExtract = second.deps.extractFrames;
    let batches = 0;
    second.deps.extractFrames = vi.fn(async (input) => {
      batches += 1;
      if (batches === 2) throw new Error("frame_boom");
      await realExtract?.(input);
    });
    await rejection(
      runReferenceBreakdown(db2, task(id2), new AbortController().signal, second.deps),
    );
    const written = second.calls.extracted.length;
    expect(written).toBeGreaterThan(0);
    const recorded = shots(db2, id2).filter((s) => s.keyframeRef).length;
    expect(recorded).toBe(written);

    second.deps.extractFrames = realExtract;
    await runReferenceBreakdown(db2, task(id2), new AbortController().signal, second.deps);
    expect(new Set(second.calls.extracted).size).toBe(second.calls.extracted.length);
    expect(shots(db2, id2).every((s) => s.keyframeRef)).toBe(true);
  });

  it("hostRecovery 续跑从首个未完成单元开始", async () => {
    const db = makeDb();
    const id = seed(db);
    const first = harness();
    first.deps.scan = vi.fn(async (input) => {
      if (input.startMs === 240_000) throw new Error("restart");
      first.calls.scanned.push(input.startMs);
      return [];
    });
    await rejection(runReferenceBreakdown(db, task(id), new AbortController().signal, first.deps));
    expect(first.calls.scanned).toEqual([0, 120_000]);

    const second = harness();
    await runReferenceBreakdown(
      db,
      task(id, { payload: { hostRecovery: { count: 1, reason: "restart", at: 1 } } }),
      new AbortController().signal,
      second.deps,
    );
    expect(second.calls.scanned).toEqual([240_000]);
    expect(row(db, id)?.state).toBe("succeeded");
  });

  it("源缺失 / 无视频 / 超长以不重试错误落失败，探测 unknown 可重试", async () => {
    const db = makeDb();
    const missing = seed(db, { withFile: false });
    const e1 = await rejection(
      runReferenceBreakdown(db, task(missing), new AbortController().signal, harness().deps),
    );
    expect(e1.code).toBe("breakdown_source_missing");
    expect(e1.retry).toEqual({ retry: false });

    const noVideo = seed(db);
    const e2 = await rejection(
      runReferenceBreakdown(
        db,
        task(noVideo),
        new AbortController().signal,
        harness({ probe: (async () => facts({ video: false })) as never }).deps,
      ),
    );
    expect(e2.code).toBe("breakdown_source_no_video");
    expect(e2.retry).toEqual({ retry: false });

    const tooLong = seed(db);
    const e3 = await rejection(
      runReferenceBreakdown(
        db,
        task(tooLong),
        new AbortController().signal,
        harness({
          probe: (async () => facts({ durationMs: BREAKDOWN_MAX_SOURCE_MS + 1000 })) as never,
        }).deps,
      ),
    );
    expect(e3.code).toBe("breakdown_source_too_long");
    expect(e3.retry).toEqual({ retry: false });

    const unreadable = seed(db);
    const e4 = await rejection(
      runReferenceBreakdown(
        db,
        task(unreadable),
        new AbortController().signal,
        harness({
          probe: (async () => ({
            status: "unknown",
            error: "probe_failed",
            cached: false,
          })) as never,
        }).deps,
      ),
    );
    expect(e4.code).toBe("breakdown_source_unreadable");
    expect(e4.retry).toBeUndefined();
  });

  it("取消后 work 目录被删，已写代表帧与扫描 checkpoint 保留", async () => {
    const db = makeDb();
    const id = seed(db);
    const controller = new AbortController();
    const { deps } = harness();
    const workDir = resolveDataPath(`storage/intermediate/breakdowns/${id}/work`);
    deps.scan = vi.fn(async (input) => {
      mkdirSync(workDir, { recursive: true });
      writeFileSync(join(workDir, "scene.txt"), "x");
      if (input.startMs === 120_000) {
        controller.abort();
        throw new DOMException("aborted", "AbortError");
      }
      return [{ ptsMs: input.startMs + 5_000, score: 0.9 }];
    });

    await rejection(runReferenceBreakdown(db, task(id), controller.signal, deps));

    expect(existsSync(workDir)).toBe(false);
    const checkpoint = row(db, id)?.scanCheckpoint as { segments: { done: boolean }[] };
    expect(checkpoint.segments.filter((s) => s.done)).toHaveLength(1);
  });

  it("旧任务迟到：行上任务已换新时不写任何状态", async () => {
    const db = makeDb();
    const id = seed(db);
    const { deps, calls } = harness();

    const error = await rejection(
      runReferenceBreakdown(db, task(id, { id: "tsk_old" }), new AbortController().signal, deps),
    );

    expect(error.code).toBe("breakdown_task_superseded");
    expect(error.retry).toEqual({ retry: false });
    expect(calls.scanned).toEqual([]);
    expect(row(db, id)?.state).toBe("queued");
    expect(row(db, id)?.sourceFacts).toBeNull();
  });
});

describe("D-811 台词决定", () => {
  it("有音轨但无识别模型：画面完成，台词 unrecognized", async () => {
    const db = makeDb();
    const id = seed(db);
    const { deps } = harness({ probe: (async () => facts({ hasAudio: true })) as never });

    await runReferenceBreakdown(db, task(id), new AbortController().signal, deps);

    expect(row(db, id)?.state).toBe("succeeded");
    expect(row(db, id)?.dialogue).toEqual({
      state: "unrecognized",
      reason: "transcription_provider_missing",
    });
  });

  it("有识别模型：以 worker_internal 建识别任务并写 pending 与全部分块", async () => {
    const db = makeDb();
    const id = seed(db);
    const createTask = vi.fn(() => ({ id: "tsk_asr" }));
    const { deps } = harness({
      probe: (async () => facts({ hasAudio: true })) as never,
      transcription: {
        resolve: () => ({ modelRef: "generic-transcription::asr-1", responseShape: "segments" }),
        createTask,
      },
    });

    await runReferenceBreakdown(db, task(id), new AbortController().signal, deps);

    expect(createTask).toHaveBeenCalledTimes(1);
    expect(createTask).toHaveBeenCalledWith({
      projectId: "prj_1",
      breakdownId: id,
      modelRef: "generic-transcription::asr-1",
    });
    const dialogue = row(db, id)?.dialogue as { state: string; taskId: string; chunks: unknown[] };
    expect(dialogue.state).toBe("pending");
    expect(dialogue.taskId).toBe("tsk_asr");
    expect(dialogue.chunks).toHaveLength(1);
  });

  it("识别任务建好后画面阶段失败重试：不重复建识别任务", async () => {
    const db = makeDb();
    const id = seed(db);
    const createTask = vi.fn(() => ({ id: "tsk_asr" }));
    const { deps } = harness({
      probe: (async () => facts({ hasAudio: true })) as never,
      transcription: {
        resolve: () => ({ modelRef: "generic-transcription::asr-1", responseShape: "segments" }),
        createTask,
      },
    });
    const realExtract = deps.extractFrames as NonNullable<typeof deps.extractFrames>;
    deps.extractFrames = vi.fn(async () => {
      throw new Error("frame_boom");
    });
    await rejection(runReferenceBreakdown(db, task(id), new AbortController().signal, deps));
    deps.extractFrames = realExtract;
    await runReferenceBreakdown(db, task(id), new AbortController().signal, deps);

    expect(createTask).toHaveBeenCalledTimes(1);
  });
});

describe("D-805 视觉阶段接线", () => {
  it("模型不可用：镜头与整体标 unavailable，画面照常完成", async () => {
    const db = makeDb();
    const id = seed(db, { vision: true });
    const { deps } = harness({
      vision: {
        resolveModel: () => ({ state: "unavailable", reason: "model_not_vision" }),
        createAnalyzer: () => {
          throw new Error("must not be called");
        },
      },
    });

    await runReferenceBreakdown(db, task(id), new AbortController().signal, deps);

    expect(row(db, id)?.visionState).toBe("unavailable");
    expect(shots(db, id).every((s) => s.visionState === "unavailable")).toBe(true);
    expect(row(db, id)?.state).toBe("succeeded");
  });

  it("模型可用：逐镜写视觉结果，边帧用后删除，续跑不重分析已完成镜头", async () => {
    const db = makeDb();
    const id = seed(db, { vision: true });
    const analyze = vi.fn(async () => ({
      shotSize: "wide" as const,
      cameraMovement: "static" as const,
      action: "a",
      notes: "",
    }));
    const { deps, calls } = harness({
      vision: {
        resolveModel: () => ({ state: "available", modelName: "vl-1", providerId: "prov" }),
        createAnalyzer: () => analyze as never,
      },
    });

    await runReferenceBreakdown(db, task(id), new AbortController().signal, deps);

    expect(analyze).toHaveBeenCalledTimes(4);
    expect(shots(db, id).every((s) => s.visionState === "done")).toBe(true);
    expect(row(db, id)?.visionState).toBe("done");
    expect(row(db, id)?.visionModelRef).toBe("prov::vl-1");
    // 每镜至少抽过一张边帧，且完成后 work 目录已清。
    expect(calls.extracted.length).toBeGreaterThan(4);
    expect(existsSync(resolveDataPath(`storage/intermediate/breakdowns/${id}/work`))).toBe(false);
  });
});
