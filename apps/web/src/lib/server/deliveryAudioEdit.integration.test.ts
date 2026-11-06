/**
 * 配音剪辑与成片对白的衔接（D-1219 不变量）：选中剪辑预混后，句轴、分镜音频路径与时间线对白身份都跟着换，
 * 改选回原预混即还原；逐句行永远不可选，候选条只认预混角色。
 *
 * 真实依赖：内存 SQLite + R: 下的 Data Root；ffmpeg 与时长探测经 deps 注入（只验证数据通道，不验证音频内容）。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  createDb,
  mediaCandidates,
  projects,
  resolveDataPath,
  runMigrations,
  scriptEpisodes,
  storyboards,
  users,
} from "@muvka/db";
import type { TaskRow } from "@muvka/tasks";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { planAudioEdit, runAudioCandidateEdit } from "./audioEditWorker";
import { resolveShotFacts } from "./deliveryTimeline";
import { recordMediaCandidate, selectMediaCandidate } from "./mediaCandidates";
import { layoutDialogueLines } from "./shotDialoguePremix";
import {
  encodeTtsLineFingerprint,
  listStoryboardAudioRoles,
  loadShotDialogueLines,
} from "./shotDialogueTimeline";

const tempBase =
  process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude\\MarkArtLand\\E07-delivery-audio-edit";
mkdirSync(tempBase, { recursive: true });
const previousDataDir = process.env.MUVKA_DATA_DIR;
const dataDir = mkdtempSync(join(tempBase, "data-"));
process.env.MUVKA_DATA_DIR = dataDir;
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const durations = new Map<string, number>([
  ["l1.wav", 1000],
  ["l2.wav", 800],
  ["mix.wav", 2600],
  ["line-L1.wav", 600],
]);

function writeBody(ref: string) {
  const full = resolveDataPath(ref);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, ref);
}

function seed() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "U", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "prj_1",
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
  db.insert(scriptEpisodes)
    .values({ id: "ep_1", projectId: "prj_1", episode: 1, name: "e", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(storyboards)
    .values({
      id: "sb_1",
      projectId: "prj_1",
      scriptEpisodeId: "ep_1",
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
  const placed = layoutDialogueLines([
    { ms: 1000, speaker: "A" },
    { ms: 800, speaker: "B" },
  ]);
  const line = (lineId: string, speaker: string, file: string, index: number, ms: number) => {
    writeBody(`storage/audio/${file}`);
    return recordMediaCandidate(db, {
      projectId: "prj_1",
      targetKind: "storyboard",
      targetId: "sb_1",
      mediaKind: "audio",
      filePath: `storage/audio/${file}`,
      state: "succeeded",
      createdAt: 10 + index,
      inputFingerprint: encodeTtsLineFingerprint({
        taskId: "tts_1",
        lineId,
        speaker,
        text: `text-${lineId}`,
        voiceProfileId: `vp_${speaker}`,
        anchorSha256: `sha_${speaker}`,
        anchorTranscript: "anchor",
        model: "tts::m",
        startMs: placed[index]?.startMs ?? 0,
        endMs: (placed[index]?.startMs ?? 0) + ms,
      }),
    });
  };
  const l1 = line("L1", "A", "l1.wav", 0, 1000);
  line("L2", "B", "l2.wav", 1, 800);
  writeBody("storage/audio/mix.wav");
  const mix = recordMediaCandidate(db, {
    projectId: "prj_1",
    targetKind: "storyboard",
    targetId: "sb_1",
    mediaKind: "audio",
    filePath: "storage/audio/mix.wav",
    state: "succeeded",
    inputFingerprint: "tts-premix:tts_1",
    createdAt: 12,
    select: true,
  });
  return { db, l1, mix };
}

const deps = {
  runFfmpeg: async (args: string[]) => {
    const out = args[args.length - 1] as string;
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, "wav");
  },
  probeDurationMs: async (path: string) => durations.get(basename(path)) ?? 1,
};

const dialogueOf = (db: ReturnType<typeof seed>["db"]) => {
  const result = resolveShotFacts(db, "prj_1", "ep_1", "trk_x", "sb_1");
  if (!result.ok) throw new Error("shot facts unavailable");
  return result.value[0]?.dialogue;
};

describe("audio edit and the delivery dialogue identity", () => {
  it("selecting the edited premix moves the axis, audio path and timeline identity; reselecting restores them", async () => {
    const { db, l1, mix } = seed();
    const original = {
      lines: loadShotDialogueLines(db, "prj_1", "sb_1"),
      dialogue: dialogueOf(db),
    };
    expect(original.dialogue).toMatchObject({
      audioPath: "storage/audio/mix.wav",
      ttsTaskId: "tts_1",
    });

    const spec = {
      mode: "lines" as const,
      sourceCandidateId: mix.id,
      lines: [
        {
          lineId: "L1",
          segments: [{ kind: "clip" as const, sourceCandidateId: l1.id, startMs: 0, endMs: 600 }],
          speed: { kind: "factor" as const, value: 1 },
        },
      ],
    };
    const plan = await planAudioEdit(db, "prj_1", "sb_1", spec, deps);
    const task = {
      id: "edit_i1",
      projectId: "prj_1",
      type: "audio_candidate_edit",
      state: "running",
      payload: { request: spec, editHash: plan.editHash },
      relatedObject: { kind: "storyboard", id: "sb_1" },
      model: null,
      createdAt: 1,
    } as unknown as TaskRow;
    await runAudioCandidateEdit(db, task, undefined, deps);

    // 登记不改变当前选中，也就不改变句轴与对白身份
    expect(dialogueOf(db)).toEqual(original.dialogue);
    const edited = db
      .select()
      .from(mediaCandidates)
      .where(eq(mediaCandidates.derivationKey, "audio-edit:edit_i1:mix"))
      .get();
    expect(edited?.selected).toBe(false);

    const selected = selectMediaCandidate(db, {
      projectId: "prj_1",
      candidateId: edited?.id ?? "",
    });
    expect("candidate" in selected).toBe(true);

    const placed = layoutDialogueLines([
      { ms: 600, speaker: "A" },
      { ms: 800, speaker: "B" },
    ]);
    // 字幕与对白 stem 都读这份句轴：时刻是新布局，且与新预混同一次剪辑任务
    expect(
      loadShotDialogueLines(db, "prj_1", "sb_1").map((l) => [l.taskId, l.startMs, l.endMs]),
    ).toEqual([
      ["edit_i1", placed[0]?.startMs, placed[0]?.endMs],
      ["edit_i1", placed[1]?.startMs, placed[1]?.endMs],
    ]);
    const after = dialogueOf(db);
    expect(after?.ttsTaskId).toBe("edit_i1");
    expect(after?.audioPath).toBe(edited?.filePath);
    // 对白身份变了，依赖它的成片时间线读时过期
    expect(after).not.toEqual(original.dialogue);

    selectMediaCandidate(db, { projectId: "prj_1", candidateId: mix.id });
    expect(loadShotDialogueLines(db, "prj_1", "sb_1")).toEqual(original.lines);
    expect(dialogueOf(db)).toEqual(original.dialogue);
  });

  it("keeps the line rows out of the selectable mix list and the edited premix editable again", async () => {
    const { db, l1, mix } = seed();
    const spec = {
      mode: "lines" as const,
      sourceCandidateId: mix.id,
      lines: [
        {
          lineId: "L1",
          segments: [{ kind: "clip" as const, sourceCandidateId: l1.id, startMs: 0, endMs: 600 }],
          speed: { kind: "factor" as const, value: 1 },
        },
      ],
    };
    const plan = await planAudioEdit(db, "prj_1", "sb_1", spec, deps);
    await runAudioCandidateEdit(
      db,
      {
        id: "edit_i2",
        projectId: "prj_1",
        type: "audio_candidate_edit",
        state: "running",
        payload: { request: spec, editHash: plan.editHash },
        relatedObject: { kind: "storyboard", id: "sb_1" },
        model: null,
        createdAt: 1,
      } as unknown as TaskRow,
      undefined,
      deps,
    );
    const roles = listStoryboardAudioRoles(db, "prj_1", "sb_1");
    const lineRows = db
      .select()
      .from(mediaCandidates)
      .all()
      .filter((row) => row.inputFingerprint?.startsWith("tts-line:"));
    expect(lineRows).toHaveLength(4);
    for (const row of lineRows) {
      expect(roles.get(row.id)).toEqual({ audioRole: "line", audioEditMode: null });
      expect(selectMediaCandidate(db, { projectId: "prj_1", candidateId: row.id })).toMatchObject({
        error: "candidate_not_selectable",
      });
    }
    const edited = db
      .select()
      .from(mediaCandidates)
      .where(eq(mediaCandidates.derivationKey, "audio-edit:edit_i2:mix"))
      .get();
    expect(roles.get(edited?.id ?? "")).toEqual({ audioRole: "mix", audioEditMode: "lines" });
  });
});
