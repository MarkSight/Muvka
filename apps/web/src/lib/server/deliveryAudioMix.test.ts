/**
 * 交付合成的分层 stem 构建（D-309 / D-417 / D-418）：按冻结的 `audio` 与 TTS 产物生成对白 / 环境 / 配乐三条 stem，
 * 以及外挂 `.srt` 与署名清单。
 *
 * 规格：
 *   1. 对白 stem：每个分镜的 TTS 预混按成片时间线摆放（条目起点 + 镜内偏移）；`.srt` 的时间取 TTS 实测时间轴，不烧录。
 *   2. 环境 stem：同场景连续条目的床合并成一段（不重启），场景切换处交叉淡化；一次性音效按冻结的时刻摆放。
 *   3. 配乐 stem：带冻结的淡入淡出；三条 stem 的总长都等于成片总长。
 *   4. 缺素材不阻断：冻结引用的媒体版本找不到文件 → `sound_file_missing` 警告，其余照常；冻结时记的 `qa.warnings` 一并带出。
 *   5. `cc_by` 素材汇总进署名清单；没有任何音频层时不生成 stem、字幕与署名都是空串。
 * 替身：ffmpeg 执行器只记录参数并落占位文件、预混时长由探测替身给出（真实混音响度见 `ffmpegMixLoudness.test`）。
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storyboards, toDataRef, videoTrackStoryboards, videoTracks } from "@markartland/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  VOICE_CONTEXT,
  type VoiceTestDb,
  makeVoiceDb,
  seedAudioVersion,
} from "./__fixtures__/voiceWorkerKit";
import { registerSoundEntry } from "./dataObjects/soundLibraryCommands";
import { buildDeliveryMix } from "./deliveryAudioMix";
import { buildTimelineAudioJson } from "./deliveryTimeline";
import { recordMediaCandidate } from "./mediaCandidates";
import { encodeTtsLineFingerprint } from "./shotDialogueTimeline";

const dataRoot = mkdtempSync(join(tmpdir(), "delivery-audio-mix-"));
const previousDataRoot = process.env.MARKARTLAND_DATA_DIR;
beforeAll(() => {
  process.env.MARKARTLAND_DATA_DIR = dataRoot;
});
afterAll(() => {
  if (previousDataRoot === undefined) delete process.env.MARKARTLAND_DATA_DIR;
  else process.env.MARKARTLAND_DATA_DIR = previousDataRoot;
  rmSync(dataRoot, { recursive: true, force: true });
});

let counter = 0;
function entry(
  db: VoiceTestDb,
  layer: "ambient" | "sfx" | "music",
  category: string,
  durationMs: number,
  license: unknown = { kind: "own", declaredByUserId: "usr_1", declaredAt: 1 },
) {
  counter += 1;
  const registered = registerSoundEntry(db, VOICE_CONTEXT, {
    mediaVersionId: seedAudioVersion(db, dataRoot, `mix_${counter}`),
    layer,
    category,
    source: "user_recorded",
    license,
    durationMs,
    loopable: layer !== "sfx",
    title: `${category} ${counter}`,
  });
  if (!registered.ok) throw new Error(registered.message);
  return registered.value;
}

function fixture() {
  const db = makeVoiceDb([]);
  mkdirDialogue();
  for (const index of [0, 1]) {
    const n = index + 1;
    const premix = join(dataRoot, `premix_${n}.wav`);
    writeFileSync(premix, "premix");
    db.insert(storyboards)
      .values({
        id: `sb_${n}`,
        projectId: "prj_1",
        order: index,
        durationSec: index === 0 ? 5 : 7,
        audioPath: index === 0 ? toDataRef(premix) : null,
        videoDesc: {},
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(videoTracks)
      .values({ id: `trk_${n}`, projectId: "prj_1", order: index, createdAt: 1, updatedAt: 1 })
      .run();
    db.insert(videoTrackStoryboards)
      .values({
        id: `m_${n}`,
        projectId: "prj_1",
        videoTrackId: `trk_${n}`,
        storyboardId: `sb_${n}`,
        order: 0,
      })
      .run();
  }
  // 第一镜有两句台词：镜内 300–1300 ms 与 1700–2700 ms。
  for (const line of [
    { lineId: "l1", text: "你来了", startMs: 300, endMs: 1300 },
    { lineId: "l2", text: "我来了", startMs: 1700, endMs: 2700 },
  ]) {
    recordMediaCandidate(db, {
      projectId: "prj_1",
      targetKind: "storyboard",
      targetId: "sb_1",
      mediaKind: "audio",
      filePath: null,
      state: "succeeded",
      inputFingerprint: encodeTtsLineFingerprint({
        taskId: "t",
        speaker: "林晚",
        voiceProfileId: "vp",
        anchorSha256: "sha",
        anchorTranscript: "a",
        model: "m",
        ...line,
      }),
    });
  }
  recordMediaCandidate(db, {
    projectId: "prj_1",
    targetKind: "storyboard",
    targetId: "sb_1",
    mediaKind: "audio",
    filePath: toDataRef(join(dataRoot, "premix_1.wav")),
    state: "succeeded",
    inputFingerprint: "tts-premix:t",
    select: true,
  });
  return db;
}

function mkdirDialogue() {
  // 占位：预混文件直接写在 Data Root 根下，无需子目录。
}

const run = () => {
  const calls: string[][] = [];
  return {
    calls,
    deps: {
      runFfmpeg: async (args: string[]) => {
        calls.push(args);
        writeFileSync(args[args.length - 1] as string, "stem");
      },
      probeDurationMs: async () => 3000,
    },
  };
};

const workDir = () => () => mkdtempSync(join(dataRoot, "work-"));

describe("buildDeliveryMix", () => {
  it("对白 / 环境 / 配乐三条 stem 与字幕：对白按成片时间线摆放，字幕取 TTS 实测时间轴", async () => {
    const db = fixture();
    const bed = entry(db, "ambient", "amb.fan_hum", 30_000);
    const door = entry(db, "sfx", "sfx.door", 800);
    const music = entry(db, "music", "music.suspense", 60_000);
    const versionOf = (id: string) =>
      db.$client
        .prepare("SELECT media_version_id AS v FROM sound_library_entries WHERE id = ?")
        .get(id) as {
        v: string;
      };
    const items = [
      {
        videoTrackId: "trk_1",
        startMs: 0,
        durationMs: 5000,
        audio: buildTimelineAudioJson({
          ambient: { entryId: bed.id, mediaVersionId: versionOf(bed.id).v, offsetMs: 0, gainDb: 4 },
          sfx: [{ entryId: door.id, mediaVersionId: versionOf(door.id).v, atMs: 2000, gainDb: -3 }],
          music: {
            entryId: music.id,
            mediaVersionId: versionOf(music.id).v,
            offsetMs: 0,
            gainDb: 0,
            fadeInMs: 1500,
            fadeOutMs: 0,
          },
        }),
      },
      {
        videoTrackId: "trk_2",
        startMs: 5000,
        durationMs: 7000,
        audio: buildTimelineAudioJson({
          ambient: {
            entryId: bed.id,
            mediaVersionId: versionOf(bed.id).v,
            offsetMs: 5000,
            gainDb: 4,
          },
          sfx: [],
          music: {
            entryId: music.id,
            mediaVersionId: versionOf(music.id).v,
            offsetMs: 5000,
            gainDb: 0,
            fadeInMs: 0,
            fadeOutMs: 2000,
          },
        }),
      },
    ];
    const { calls, deps } = run();
    let dir = "";
    const createDir = () => {
      dir = mkdtempSync(join(dataRoot, "work-"));
      return dir;
    };

    const mix = await buildDeliveryMix(db, "prj_1", items, 12_000, createDir, deps);

    expect(Object.keys(mix.stems).sort()).toEqual(["ambient", "dialogue", "music"]);
    for (const path of Object.values(mix.stems)) expect(existsSync(path as string)).toBe(true);
    expect(calls).toHaveLength(3);
    const byOutput = (path?: string) =>
      calls.find((args) => args[args.length - 1] === path)?.join(" ") ?? "";
    expect(byOutput(mix.stems.dialogue)).toContain("premix_1.wav");
    expect(byOutput(mix.stems.dialogue)).toContain("adelay=0|0");
    // 同场景连续条目的床合并成一段：只读一次床文件，不重启。
    expect(byOutput(mix.stems.ambient).match(/-i /g)).toHaveLength(2);
    expect(byOutput(mix.stems.ambient)).toContain("adelay=2000|2000");
    expect(byOutput(mix.stems.music)).toContain("afade=t=in");
    expect(byOutput(mix.stems.music)).toContain("afade=t=out");
    expect(byOutput(mix.stems.music)).toContain("whole_dur=12.000");
    expect(mix.srt).toBe(
      "1\n00:00:00,300 --> 00:00:01,300\n你来了\n\n2\n00:00:01,700 --> 00:00:02,700\n我来了\n",
    );
    expect(mix.warnings).toEqual([]);
    mix.cleanup();
    expect(existsSync(dir)).toBe(false);
  });

  it("冻结引用的素材文件找不到：记 sound_file_missing 警告，其余 stem 照常；冻结时的警告一并带出", async () => {
    const db = fixture();
    const bed = entry(db, "ambient", "amb.fan_hum", 30_000);
    const bedVersion = (
      db.$client
        .prepare("SELECT media_version_id AS v FROM sound_library_entries WHERE id = ?")
        .get(bed.id) as { v: string }
    ).v;
    const items = [
      {
        videoTrackId: "trk_1",
        startMs: 0,
        durationMs: 5000,
        audio: {
          ...buildTimelineAudioJson({
            ambient: { entryId: bed.id, mediaVersionId: bedVersion, offsetMs: 0, gainDb: 0 },
            sfx: [{ entryId: "gone", mediaVersionId: "mdv_gone", atMs: 1000, gainDb: 0 }],
          }),
          qa: { warnings: [{ code: "sfx_missing", category: "sfx.door" }] },
        },
      },
    ];
    const { deps } = run();

    const mix = await buildDeliveryMix(db, "prj_1", items, 5000, workDir(), deps);

    expect(Object.keys(mix.stems).sort()).toEqual(["ambient", "dialogue"]);
    expect(mix.warnings.map((w) => w.code).sort()).toEqual(["sfx_missing", "sound_file_missing"]);
    expect(mix.warnings.find((w) => w.code === "sound_file_missing")).toMatchObject({
      mediaVersionId: "mdv_gone",
    });
  });

  it("cc_by 素材汇总进署名清单；没有任何音频层时不生成 stem", async () => {
    const db = fixture();
    // 去掉台词与预混，只剩一个 cc_by 配乐。
    db.update(storyboards).set({ audioPath: null }).where(eq(storyboards.id, "sb_1")).run();
    const credit = entry(db, "music", "music.suspense", 60_000, {
      kind: "cc_by",
      attribution: "Alice, CC BY 4.0",
      declaredByUserId: "usr_1",
      declaredAt: 1,
    });
    const version = (
      db.$client
        .prepare("SELECT media_version_id AS v FROM sound_library_entries WHERE id = ?")
        .get(credit.id) as { v: string }
    ).v;
    const { calls, deps } = run();

    const withMusic = await buildDeliveryMix(
      db,
      "prj_1",
      [
        {
          videoTrackId: "trk_1",
          startMs: 0,
          durationMs: 5000,
          audio: buildTimelineAudioJson({
            sfx: [],
            music: {
              entryId: credit.id,
              mediaVersionId: version,
              offsetMs: 0,
              gainDb: 0,
              fadeInMs: 0,
              fadeOutMs: 0,
            },
          }),
        },
      ],
      5000,
      workDir(),
      deps,
    );
    expect(withMusic.attribution).toContain("Alice, CC BY 4.0");

    calls.length = 0;
    const none = await buildDeliveryMix(
      db,
      "prj_1",
      [{ videoTrackId: "trk_2", startMs: 0, durationMs: 7000, audio: {} }],
      7000,
      workDir(),
      deps,
    );
    expect(none.stems).toEqual({});
    expect(none.srt).toBe("");
    expect(none.attribution).toBe("");
    expect(calls).toHaveLength(0);
  });
});
