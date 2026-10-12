/**
 * 交付时间线的分层音频规划与冻结（D-416 / D-417 / D-418 / D-419）：把素材库里的环境床、音效与配乐
 * 规划成每个时间线条目的 `audio` 冻结结构。
 *
 * 规格：
 *   1. 素材库里没有任何可用条目：不规划，所有条目 `null`（没装素材库不产生任何音频层，也不产生警告噪声）。
 *   2. 有素材时：床取分镜音效 cue 的主床类别，`ambient_only` 镜头加 4 dB；一次性音效排进镜内且避开台词起始；
 *      配乐按情绪桶取段并带淡入淡出；集末钩子音以音效项落在最后一镜末尾。
 *   3. 同场景连续条目的床读取偏移按累计时间推进（不在剪切点重启）。
 *   4. 缺素材不阻断：`sfx_missing` / `sfx_unmapped` / `bed_missing` 记进该条目的警告；床缺失时用房间底噪最低档兜底。
 *   5. 项目级选择：场景「换一张床」覆盖自动挑选；该集配乐显式关闭后不规划配乐与钩子音。
 *   6. 同一输入得到逐字相同的结果（进指纹的输入必须确定）；已停用条目不参与。
 * fixture：内存库；两条各一个分镜的轨（同场景「画室」，5 s 与 7 s）；素材条目由测试按需登记。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storyboards, videoTrackStoryboards, videoTracks } from "@markartland/db";
import type { SoundLibraryLayer } from "@markartland/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  VOICE_CONTEXT,
  type VoiceTestDb,
  makeVoiceDb,
  seedAudioVersion,
} from "./__fixtures__/voiceWorkerKit";
import { setProjectSoundChoice } from "./dataObjects/projectSoundChoiceCommands";
import { registerSoundEntry, retireSoundEntry } from "./dataObjects/soundLibraryCommands";
import { planDeliveryAudio } from "./deliveryAudioPlan";

const dataRoot = mkdtempSync(join(tmpdir(), "delivery-audio-plan-"));
const previousDataRoot = process.env.MARKARTLAND_DATA_DIR;
beforeAll(() => {
  process.env.MARKARTLAND_DATA_DIR = dataRoot;
});
afterAll(() => {
  if (previousDataRoot === undefined) delete process.env.MARKARTLAND_DATA_DIR;
  else process.env.MARKARTLAND_DATA_DIR = previousDataRoot;
  rmSync(dataRoot, { recursive: true, force: true });
});

const effect = (text: string, category: string) => ({ text, category });

function makeDb(shots: { soundEffects?: unknown[]; emotion?: string }[] = [{}, {}]) {
  const db = makeVoiceDb([]);
  const durations = [5, 7];
  shots.forEach((shot, index) => {
    const n = index + 1;
    db.insert(storyboards)
      .values({
        id: `sb_${n}`,
        projectId: "prj_1",
        order: index,
        sceneNo: 1,
        durationSec: durations[index] ?? 5,
        videoDesc: {
          scene: "画室",
          soundEffects: shot.soundEffects ?? [],
          emotion: shot.emotion ?? "",
        },
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(videoTracks)
      .values({
        id: `trk_${n}`,
        projectId: "prj_1",
        order: index,
        durationSec: durations[index] ?? 5,
        createdAt: 1,
        updatedAt: 1,
      })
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
  });
  return db;
}

let entryCounter = 0;
function addEntry(
  db: VoiceTestDb,
  layer: SoundLibraryLayer,
  category: string,
  durationMs: number,
  loopable = layer !== "sfx",
) {
  entryCounter += 1;
  const result = registerSoundEntry(db, VOICE_CONTEXT, {
    mediaVersionId: seedAudioVersion(db, dataRoot, `snd_${entryCounter}`),
    layer,
    category,
    source: "user_recorded",
    license: { kind: "own", declaredByUserId: "usr_1", declaredAt: 1 },
    durationMs,
    loopable,
    title: category,
  });
  if (!result.ok) throw new Error(result.message);
  return result.value;
}

const ITEMS = [
  { scriptEpisodeId: "ep_1", videoTrackId: "trk_1", startMs: 0, durationMs: 5000 },
  { scriptEpisodeId: "ep_1", videoTrackId: "trk_2", startMs: 5000, durationMs: 7000 },
];

describe("planDeliveryAudio", () => {
  it("素材库里没有可用条目：所有条目都不规划", () => {
    const db = makeDb([{ soundEffects: [effect("风扇嗡鸣", "amb.fan_hum")] }, {}]);

    expect(planDeliveryAudio(db, VOICE_CONTEXT, ITEMS)).toEqual({
      freezes: [null, null],
      warnings: [[], []],
    });
  });

  it("床 + 音效 + 配乐 + 集末钩子音：ambient_only 镜头床加 4 dB，音效排进镜内，配乐带淡入淡出", () => {
    const db = makeDb([
      {
        soundEffects: [effect("风扇嗡鸣", "amb.fan_hum"), effect("手机震动一次", "sfx.phone_ui")],
        emotion: "紧张",
      },
      { soundEffects: [effect("风扇嗡鸣", "amb.fan_hum")], emotion: "紧张" },
    ]);
    const fan = addEntry(db, "ambient", "amb.fan_hum", 30_000);
    const phone = addEntry(db, "sfx", "sfx.phone_ui", 800);
    const suspense = addEntry(db, "music", "music.suspense", 60_000);
    const sting = addEntry(db, "music", "music.hook_sting", 3_000, false);

    const { freezes, warnings } = planDeliveryAudio(db, VOICE_CONTEXT, ITEMS);

    expect(warnings).toEqual([[], []]);
    const first = freezes[0];
    expect(first?.ambient).toMatchObject({ entryId: fan.id, offsetMs: 0, gainDb: 4 });
    const phoneShot = first?.sfx.find((s) => s.entryId === phone.id);
    expect(phoneShot?.atMs).toBeGreaterThanOrEqual(250);
    expect(phoneShot?.atMs).toBeLessThanOrEqual(5000 - 500);
    expect(first?.music).toMatchObject({
      entryId: suspense.id,
      offsetMs: 0,
      fadeInMs: 1500,
    });
    // 第二个条目是集末：同场景床偏移按累计时间推进，钩子音落在最后一镜末尾（相对条目起点）。
    const second = freezes[1];
    expect(second?.ambient).toMatchObject({ entryId: fan.id, offsetMs: 5000 });
    const stingShot = second?.sfx.find((s) => s.entryId === sting.id);
    expect(stingShot?.atMs).toBe(7000 - 3000);
    expect(second?.music).toMatchObject({ entryId: suspense.id, offsetMs: 5000, fadeOutMs: 2000 });
  });

  it("缺素材不阻断：sfx_missing / sfx_unmapped 记进警告，床缺失用房间底噪最低档兜底", () => {
    const db = makeDb([
      {
        soundEffects: [
          effect("风扇嗡鸣", "amb.fan_hum"),
          effect("门被推开", "sfx.door"),
          effect("某种说不清的声音", "other"),
        ],
      },
      {},
    ]);
    const roomTone = addEntry(db, "ambient", "amb.room_tone", 30_000);

    const { freezes, warnings } = planDeliveryAudio(db, VOICE_CONTEXT, ITEMS);

    expect(freezes[0]?.ambient).toMatchObject({ entryId: roomTone.id, gainDb: -12 });
    const codes = (warnings[0] ?? []).map((w) => w.code).sort();
    expect(codes).toEqual(["bed_missing", "sfx_missing", "sfx_unmapped"]);
    expect(warnings[0]?.find((w) => w.code === "sfx_missing")).toMatchObject({
      category: "sfx.door",
    });
  });

  it("项目级选择：场景换床覆盖自动挑选；该集配乐关闭后不规划配乐与钩子音", () => {
    const db = makeDb([
      { soundEffects: [effect("风扇嗡鸣", "amb.fan_hum")], emotion: "紧张" },
      { soundEffects: [effect("风扇嗡鸣", "amb.fan_hum")], emotion: "紧张" },
    ]);
    addEntry(db, "ambient", "amb.fan_hum", 30_000);
    const chosen = addEntry(db, "ambient", "amb.fan_hum", 40_000);
    addEntry(db, "music", "music.suspense", 60_000);
    addEntry(db, "music", "music.hook_sting", 3_000, false);
    const sceneChoice = setProjectSoundChoice(db, VOICE_CONTEXT, {
      targetKind: "scene_bed",
      targetKey: "画室",
      category: "amb.fan_hum",
      entryId: chosen.id,
    });
    expect(sceneChoice.ok).toBe(true);
    const musicOff = setProjectSoundChoice(db, VOICE_CONTEXT, {
      targetKind: "episode_music",
      targetKey: "ep_1",
      entryId: null,
    });
    expect(musicOff.ok).toBe(true);

    const { freezes } = planDeliveryAudio(db, VOICE_CONTEXT, ITEMS);

    expect(freezes[0]?.ambient?.entryId).toBe(chosen.id);
    expect(freezes[0]?.music).toBeUndefined();
    expect(freezes[1]?.sfx).toEqual([]);
  });

  it("同一输入得到相同结果；已停用的条目不参与", () => {
    const db = makeDb([{ soundEffects: [effect("风扇嗡鸣", "amb.fan_hum")] }, {}]);
    const kept = addEntry(db, "ambient", "amb.fan_hum", 30_000);
    const retired = addEntry(db, "ambient", "amb.fan_hum", 30_000);
    retireSoundEntry(db, VOICE_CONTEXT, retired.id);

    const first = planDeliveryAudio(db, VOICE_CONTEXT, ITEMS);
    const second = planDeliveryAudio(db, VOICE_CONTEXT, ITEMS);

    expect(second).toEqual(first);
    expect(first.freezes[0]?.ambient?.entryId).toBe(kept.id);
  });
});
