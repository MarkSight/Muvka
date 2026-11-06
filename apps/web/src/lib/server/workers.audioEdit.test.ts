/**
 * 配音剪辑 worker（D-1218 / D-1219）：逐句 / 整段渲染、候选与血缘登记、幂等续跑、取消与失败清理。
 *
 * 真实依赖：内存 SQLite（跑真实迁移）+ R: 下的临时 Data Root。ffmpeg 与时长探测经 deps 注入：
 * 假 ffmpeg 只把输出文件写出来，参数形状另由 `ffmpeg.audioEdit.test.ts` 锁定。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  createDb,
  mediaCandidateSources,
  mediaCandidates,
  projects,
  resolveDataPath,
  runMigrations,
  storyboards,
  users,
} from "@muvka/db";
import { MediaDerivationParamsSchema } from "@muvka/shared";
import type { TaskRow } from "@muvka/tasks";
import { and, asc, eq } from "drizzle-orm";
import { afterAll, describe, expect, it, vi } from "vitest";
import { AudioEditError, runAudioCandidateEdit } from "./audioEditWorker";
import { recordMediaCandidate } from "./mediaCandidates";
import { layoutDialogueLines } from "./shotDialoguePremix";
import {
  encodeTtsLineFingerprint,
  loadShotDialogueLineCandidates,
  loadShotDialogueLines,
} from "./shotDialogueTimeline";
import { storageRoot } from "./storage";

const tempBase = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude\\MarkArtLand\\E07-audio-edit-worker";
mkdirSync(tempBase, { recursive: true });
const previousDataDir = process.env.MUVKA_DATA_DIR;
const dataDir = mkdtempSync(join(tempBase, "data-"));
process.env.MUVKA_DATA_DIR = dataDir;
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const PROJECT = "prj_1";
const SB = "sb_1";

function writeBody(ref: string) {
  const full = resolveDataPath(ref);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, ref);
}

/** 源文件的假时长，按文件名查；剪辑输出的时长由各用例自己登记。 */
const durations = new Map<string, number>();

const SPEAKER_A = "A";
const SPEAKER_B = "B";

function seed() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "U", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: PROJECT,
      userId: "usr_1",
      name: "P",
      intro: "",
      projectType: "comic_drama",
      artStyle: "",
      genre: "",
      episodeCount: 1,
      episodeDurationSec: 60,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(storyboards)
    .values({
      id: SB,
      projectId: PROJECT,
      scriptEpisodeId: null,
      episode: 1,
      sceneNo: 1,
      order: 0,
      durationSec: 5,
      visualPrompt: "p",
      videoDesc: {},
      relatedAssetIds: [],
      createdAt: 1,
      updatedAt: 1,
    })
    .run();

  const line = (input: {
    taskId: string;
    lineId: string;
    speaker: string;
    text: string;
    file: string;
    ms: number;
    startMs: number;
    createdAt: number;
  }) => {
    const ref = `storage/audio/${input.file}`;
    writeBody(ref);
    durations.set(input.file, input.ms);
    return recordMediaCandidate(db, {
      projectId: PROJECT,
      targetKind: "storyboard",
      targetId: SB,
      mediaKind: "audio",
      filePath: ref,
      state: "succeeded",
      prompt: input.text,
      model: "tts::m",
      createdAt: input.createdAt,
      inputFingerprint: encodeTtsLineFingerprint({
        taskId: input.taskId,
        lineId: input.lineId,
        speaker: input.speaker,
        text: input.text,
        voiceProfileId: `vp_${input.speaker}`,
        anchorSha256: `sha_${input.speaker}`,
        anchorTranscript: "anchor",
        model: "tts::m",
        requestFingerprint: `req_${input.taskId}_${input.lineId}`,
        startMs: input.startMs,
        endMs: input.startMs + input.ms,
      }),
    });
  };
  const timing = layoutDialogueLines([
    { ms: 1000, speaker: SPEAKER_A },
    { ms: 800, speaker: SPEAKER_B },
  ]);
  const l1 = line({
    taskId: "tts_1",
    lineId: "L1",
    speaker: SPEAKER_A,
    text: "hello",
    file: "l1.wav",
    ms: 1000,
    startMs: timing[0]?.startMs ?? 0,
    createdAt: 10,
  });
  const l2 = line({
    taskId: "tts_1",
    lineId: "L2",
    speaker: SPEAKER_B,
    text: "world",
    file: "l2.wav",
    ms: 800,
    startMs: timing[1]?.startMs ?? 0,
    createdAt: 11,
  });
  // 同句同音色的另一「取」，来自更早的一次合成
  const l1Take = line({
    taskId: "tts_0",
    lineId: "L1",
    speaker: SPEAKER_A,
    text: "hello",
    file: "l1b.wav",
    ms: 1200,
    startMs: 0,
    createdAt: 5,
  });
  writeBody("storage/audio/mix.wav");
  durations.set("mix.wav", 2000);
  const mix = recordMediaCandidate(db, {
    projectId: PROJECT,
    targetKind: "storyboard",
    targetId: SB,
    mediaKind: "audio",
    filePath: "storage/audio/mix.wav",
    state: "succeeded",
    prompt: "hello\nworld",
    model: "tts::m",
    inputFingerprint: "tts-premix:tts_1",
    createdAt: 12,
    select: true,
  });
  // 没有句轴的整段候选（旧数据）
  writeBody("storage/audio/whole0.wav");
  durations.set("whole0.wav", 1500);
  const whole = recordMediaCandidate(db, {
    projectId: PROJECT,
    targetKind: "storyboard",
    targetId: SB,
    mediaKind: "audio",
    filePath: "storage/audio/whole0.wav",
    state: "succeeded",
    createdAt: 3,
  });
  return { db, l1, l2, l1Take, mix, whole };
}

type Kit = ReturnType<typeof seed>;

function makeTask(id: string, request: unknown, editHash = "x"): TaskRow {
  return {
    id,
    projectId: PROJECT,
    type: "audio_candidate_edit",
    state: "running",
    payload: { request, editHash },
    relatedObject: { kind: "storyboard", id: SB },
    model: null,
    createdAt: 1,
  } as unknown as TaskRow;
}

/** 用 planAudioEdit 同款哈希给任务补上 editHash，避免用例手算。 */
async function taskFor(kit: Kit, id: string, request: unknown, probeDurations = new Map()) {
  const { planAudioEdit } = await import("./audioEditWorker");
  const spec = request as Parameters<typeof planAudioEdit>[3];
  const plan = await planAudioEdit(kit.db, PROJECT, SB, spec, {
    probeDurationMs: async (path) => durations.get(basename(path)) ?? probeDurations.get(path) ?? 1,
  });
  return makeTask(id, request, plan.editHash);
}

function deps(outputMs: Record<string, number> = {}) {
  return {
    runFfmpeg: vi.fn(async (args: string[]) => {
      const out = args[args.length - 1] as string;
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, "wav");
    }),
    probeDurationMs: async (path: string) => {
      const name = basename(path);
      const ms = outputMs[name] ?? durations.get(name);
      if (ms === undefined) throw new Error(`no fake duration for ${name}`);
      return ms;
    },
  };
}

const trimL1 = (kit: Kit) => ({
  mode: "lines" as const,
  sourceCandidateId: kit.mix.id,
  lines: [
    {
      lineId: "L1",
      segments: [{ kind: "clip" as const, sourceCandidateId: kit.l1.id, startMs: 0, endMs: 600 }],
      speed: { kind: "factor" as const, value: 1 },
    },
  ],
});

function editDir(taskId: string) {
  return join(storageRoot(null as never), "audio", `edit-${taskId}`);
}

function lineRowsOf(kit: Kit, taskId: string) {
  return loadShotDialogueLineCandidates(kit.db, PROJECT, SB, taskId);
}

describe("runAudioCandidateEdit: lines mode", () => {
  it("trims one line, re-lays out all lines and records the derived premix without selecting it", async () => {
    const kit = seed();
    const d = deps({ "line-L1.wav": 600 });
    await runAudioCandidateEdit(kit.db, await taskFor(kit, "edit_1", trimL1(kit)), undefined, d);

    const placed = layoutDialogueLines([
      { ms: 600, speaker: SPEAKER_A },
      { ms: 800, speaker: SPEAKER_B },
    ]);
    const lines = lineRowsOf(kit, "edit_1");
    expect(lines.map((l) => [l.fact.lineId, l.fact.startMs, l.fact.endMs])).toEqual([
      ["L1", placed[0]?.startMs, placed[0]?.endMs],
      ["L2", placed[1]?.startMs, placed[1]?.endMs],
    ]);
    expect(lines[0]?.fact.edit?.editHash).toMatch(/^[0-9a-f]{64}$/);
    expect(lines[1]?.fact.edit).toBeUndefined();
    // 未编辑句沿用原文件，不复制字节
    expect(lines[1]?.filePath).toBe("storage/audio/l2.wav");
    expect(lines[0]?.filePath).toContain("edit-edit_1");

    const derived = kit.db
      .select()
      .from(mediaCandidates)
      .where(eq(mediaCandidates.derivationKey, "audio-edit:edit_1:mix"))
      .get();
    expect(derived).toMatchObject({
      derivationKind: "audio_trim",
      selected: false,
      generationSnapshotRef: null,
      mediaKind: "audio",
      prompt: "hello\nworld",
      model: "tts::m",
    });
    expect(
      MediaDerivationParamsSchema.safeParse(JSON.parse(derived?.derivationParams ?? "{}")).success,
    ).toBe(true);
    const sources = kit.db
      .select()
      .from(mediaCandidateSources)
      .where(eq(mediaCandidateSources.candidateId, derived?.id ?? ""))
      .orderBy(asc(mediaCandidateSources.ordinal))
      .all();
    expect(sources.map((s) => [s.role, s.sourceCandidateId])).toEqual([
      ["base", kit.mix.id],
      ["segment", kit.l1.id],
    ]);
    // 原预混仍是选中的那条
    expect(
      kit.db.select().from(mediaCandidates).where(eq(mediaCandidates.id, kit.mix.id)).get()
        ?.selected,
    ).toBe(true);

    expect(d.runFfmpeg).toHaveBeenCalledTimes(2);
    const editArgs = (d.runFfmpeg.mock.calls[0]?.[0] ?? []).join(" ");
    expect(editArgs).toContain("atrim=start_sample=0:end_sample=28800");
    const files = readdirSync(editDir("edit_1")).sort();
    expect(files).toEqual(["line-L1.wav", "mix.wav"]);
  });

  it("splices another take of the same line, lists sources in clip order without duplicates", async () => {
    const kit = seed();
    const request = {
      mode: "lines" as const,
      sourceCandidateId: kit.mix.id,
      lines: [
        {
          lineId: "L1",
          segments: [
            { kind: "clip" as const, sourceCandidateId: kit.l1Take.id, startMs: 0, endMs: 500 },
            { kind: "silence" as const, durationMs: 200 },
            { kind: "clip" as const, sourceCandidateId: kit.l1.id, startMs: 0, endMs: 300 },
            { kind: "clip" as const, sourceCandidateId: kit.l1Take.id, startMs: 600, endMs: 700 },
          ],
          speed: { kind: "factor" as const, value: 1 },
        },
      ],
    };
    await runAudioCandidateEdit(
      kit.db,
      await taskFor(kit, "edit_2", request),
      undefined,
      deps({ "line-L1.wav": 1100 }),
    );
    const derived = kit.db
      .select()
      .from(mediaCandidates)
      .where(eq(mediaCandidates.derivationKey, "audio-edit:edit_2:mix"))
      .get();
    expect(derived?.derivationKind).toBe("audio_splice");
    const sources = kit.db
      .select()
      .from(mediaCandidateSources)
      .where(eq(mediaCandidateSources.candidateId, derived?.id ?? ""))
      .orderBy(asc(mediaCandidateSources.ordinal))
      .all();
    expect(sources.map((s) => [s.role, s.sourceCandidateId])).toEqual([
      ["base", kit.mix.id],
      ["segment", kit.l1Take.id],
      ["segment", kit.l1.id],
    ]);
  });

  it("is idempotent for the same task: a rerun finds the recorded mix and renders nothing", async () => {
    const kit = seed();
    const task = await taskFor(kit, "edit_3", trimL1(kit));
    const d = deps({ "line-L1.wav": 600 });
    await runAudioCandidateEdit(kit.db, task, undefined, d);
    const calls = d.runFfmpeg.mock.calls.length;
    const before = kit.db.select().from(mediaCandidates).all().length;
    await runAudioCandidateEdit(kit.db, task, undefined, d);
    expect(d.runFfmpeg.mock.calls.length).toBe(calls);
    expect(kit.db.select().from(mediaCandidates).all()).toHaveLength(before);
  });

  it("selecting the edited mix switches the dialogue axis to the new lines", async () => {
    const kit = seed();
    await runAudioCandidateEdit(
      kit.db,
      await taskFor(kit, "edit_4", trimL1(kit)),
      undefined,
      deps({ "line-L1.wav": 600 }),
    );
    expect(loadShotDialogueLines(kit.db, PROJECT, SB).map((l) => l.taskId)).toEqual([
      "tts_1",
      "tts_1",
    ]);
    const { selectMediaCandidate } = await import("./mediaCandidates");
    const derived = kit.db
      .select()
      .from(mediaCandidates)
      .where(eq(mediaCandidates.derivationKey, "audio-edit:edit_4:mix"))
      .get();
    selectMediaCandidate(kit.db, { projectId: PROJECT, candidateId: derived?.id ?? "" });
    expect(loadShotDialogueLines(kit.db, PROJECT, SB).map((l) => l.taskId)).toEqual([
      "edit_4",
      "edit_4",
    ]);
  });
});

describe("runAudioCandidateEdit: whole mode", () => {
  it("writes a single derived candidate with the whole key and one base source", async () => {
    const kit = seed();
    const request = {
      mode: "whole" as const,
      sourceCandidateId: kit.whole.id,
      edit: {
        segments: [
          { kind: "clip" as const, sourceCandidateId: kit.whole.id, startMs: 0, endMs: 400 },
        ],
        speed: { kind: "factor" as const, value: 1 },
      },
    };
    const before = kit.db.select().from(mediaCandidates).all().length;
    await runAudioCandidateEdit(
      kit.db,
      await taskFor(kit, "edit_5", request),
      undefined,
      deps({ "whole.wav": 400 }),
    );
    const rows = kit.db.select().from(mediaCandidates).all();
    expect(rows).toHaveLength(before + 1);
    const derived = rows.find((r) => r.derivationKey === "audio-edit:edit_5:whole");
    expect(derived).toMatchObject({ derivationKind: "audio_trim", selected: false });
    expect(JSON.parse(derived?.derivationParams ?? "{}")).toMatchObject({ mode: "whole" });
    const sources = kit.db
      .select()
      .from(mediaCandidateSources)
      .where(eq(mediaCandidateSources.candidateId, derived?.id ?? ""))
      .all();
    expect(sources.map((s) => [s.role, s.sourceCandidateId])).toEqual([["base", kit.whole.id]]);
  });
});

describe("runAudioCandidateEdit: validation and failure", () => {
  const expectRejected = async (
    kit: Kit,
    request: unknown,
    code: string,
    id: string,
  ): Promise<void> => {
    const before = kit.db.select().from(mediaCandidates).all().length;
    const task = makeTask(id, request);
    const error = await runAudioCandidateEdit(kit.db, task, undefined, deps()).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(AudioEditError);
    expect((error as AudioEditError).code).toBe(code);
    // 校验类错误不重试
    expect((error as AudioEditError).retry).toEqual({ retry: false });
    expect(kit.db.select().from(mediaCandidates).all()).toHaveLength(before);
    expect(existsSync(editDir(id))).toBe(false);
  };

  it("rejects a clip whose source belongs to a different line", async () => {
    const kit = seed();
    const request = trimL1(kit);
    request.lines[0]!.segments[0]!.sourceCandidateId = kit.l2.id;
    await expectRejected(kit, request, "audio_edit_source_mismatch", "v_1");
  });

  it("rejects an out-of-bounds range, an unknown line, a no-op and a too-short output", async () => {
    const kit = seed();
    const oob = trimL1(kit);
    oob.lines[0]!.segments[0]!.endMs = 5000;
    await expectRejected(kit, oob, "audio_edit_range_out_of_bounds", "v_2");

    const unknown = trimL1(kit);
    unknown.lines[0]!.lineId = "NOPE";
    await expectRejected(kit, unknown, "audio_edit_line_unknown", "v_3");

    const noop = trimL1(kit);
    noop.lines[0]!.segments[0]!.endMs = 1000;
    await expectRejected(kit, noop, "audio_edit_noop", "v_4");

    const short = trimL1(kit);
    short.lines[0]!.segments[0]!.endMs = 50;
    await expectRejected(kit, short, "audio_edit_output_too_short", "v_5");
  });

  it("rejects the wrong mode for the source", async () => {
    const kit = seed();
    await expectRejected(
      kit,
      {
        mode: "whole",
        sourceCandidateId: kit.mix.id,
        edit: {
          segments: [{ kind: "clip", sourceCandidateId: kit.mix.id, startMs: 0, endMs: 500 }],
          speed: { kind: "factor", value: 1 },
        },
      },
      "audio_edit_use_lines_mode",
      "v_6",
    );
    await expectRejected(
      kit,
      { ...trimL1(kit), sourceCandidateId: kit.whole.id },
      "audio_edit_lines_unavailable",
      "v_7",
    );
  });

  it("does not record anything when cancelled before rendering and removes the work directory", async () => {
    const kit = seed();
    const task = await taskFor(kit, "edit_6", trimL1(kit));
    const controller = new AbortController();
    const d = deps({ "line-L1.wav": 600 });
    d.runFfmpeg.mockImplementationOnce(async (args: string[]) => {
      writeFileSync(args[args.length - 1] as string, "wav");
      controller.abort();
    });
    const before = kit.db.select().from(mediaCandidates).all().length;
    await expect(runAudioCandidateEdit(kit.db, task, controller.signal, d)).rejects.toThrow(
      "cancelled",
    );
    expect(kit.db.select().from(mediaCandidates).all()).toHaveLength(before);
    expect(existsSync(editDir("edit_6"))).toBe(false);
  });

  it("fails with a retryable duration mismatch and leaves no candidate or file behind", async () => {
    const kit = seed();
    const task = await taskFor(kit, "edit_7", trimL1(kit));
    const before = kit.db.select().from(mediaCandidates).all().length;
    const error = await runAudioCandidateEdit(
      kit.db,
      task,
      undefined,
      deps({ "line-L1.wav": 900 }),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AudioEditError);
    expect((error as AudioEditError).code).toBe("audio_edit_duration_mismatch");
    expect((error as AudioEditError).retry).toBeUndefined();
    expect(kit.db.select().from(mediaCandidates).all()).toHaveLength(before);
    expect(existsSync(editDir("edit_7"))).toBe(false);
  });

  it("rejects a payload whose editHash does not match the request", async () => {
    const kit = seed();
    const task = makeTask("edit_8", trimL1(kit), "tampered");
    await expect(runAudioCandidateEdit(kit.db, task, undefined, deps())).rejects.toMatchObject({
      code: "audio_edit_payload_invalid",
    });
  });

  it("rolls the line rows back when the premix registration fails", async () => {
    const kit = seed();
    const task = await taskFor(kit, "edit_9", trimL1(kit));
    // 预混渲染成功后源预混被删：衍生登记因来源不存在 / 无效失败，逐句行必须一起回滚
    const d = deps({ "line-L1.wav": 600 });
    d.runFfmpeg.mockImplementation(async (args: string[]) => {
      const out = args[args.length - 1] as string;
      writeFileSync(out, "wav");
      if (out.endsWith("mix.part.wav")) {
        kit.db
          .update(mediaCandidates)
          .set({ state: "failed" })
          .where(and(eq(mediaCandidates.id, kit.mix.id)))
          .run();
      }
    });
    const before = kit.db.select().from(mediaCandidates).all().length;
    await expect(runAudioCandidateEdit(kit.db, task, undefined, d)).rejects.toBeInstanceOf(
      AudioEditError,
    );
    expect(kit.db.select().from(mediaCandidates).all()).toHaveLength(before);
    expect(lineRowsOf(kit, "edit_9")).toHaveLength(0);
  });
});
