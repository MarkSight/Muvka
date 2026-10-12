/**
 * 交付时间线预览时冻结分层音频（D-418）：条目没带 `audio` 时由规划器填上，并参与源指纹。
 *
 * 规格：
 *   1. 素材库有条目：预览为每个条目冻结环境床 / 音效 / 配乐（`audio.ambient` 等）与警告（`audio.qa.warnings`）。
 *   2. 冻结之后素材库再增删条目，已预览的时间线不会变 stale（复现一致）；同 key 同输入再预览复用同一份。
 *   3. 调用方显式给了 `audio` 的条目原样保留；素材库为空时 `audio` 仍是空对象（不产生任何层）。
 * fixture：内存库；两条轨（各一个分镜，5 s / 7 s）、已通过门禁的合成候选；素材库条目按需登记。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  mediaCandidates,
  scriptEpisodes,
  storyboards,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  VOICE_CONTEXT,
  type VoiceTestDb,
  makeVoiceDb,
  seedAudioVersion,
} from "./__fixtures__/voiceWorkerKit";
import {
  createOrReuseDeliveryGateRun,
  recordDeliveryGateResult,
  setDeliveryGateRunStatus,
} from "./dataObjects/deliveryGateCommands";
import { registerSoundEntry } from "./dataObjects/soundLibraryCommands";
import { getDeliveryTimeline, previewDeliveryTimeline } from "./deliveryTimeline";

const dataRoot = mkdtempSync(join(tmpdir(), "delivery-audio-freeze-"));
const previousDataRoot = process.env.MARKARTLAND_DATA_DIR;
beforeAll(() => {
  process.env.MARKARTLAND_DATA_DIR = dataRoot;
});
afterAll(() => {
  if (previousDataRoot === undefined) delete process.env.MARKARTLAND_DATA_DIR;
  else process.env.MARKARTLAND_DATA_DIR = previousDataRoot;
  rmSync(dataRoot, { recursive: true, force: true });
});

function fixture() {
  const db = makeVoiceDb([]);
  db.insert(scriptEpisodes)
    .values({
      id: "ep_1",
      projectId: "prj_1",
      episode: 1,
      name: "ep",
      content: "",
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
    audio?: Record<string, unknown>;
  }> = [];
  [5, 7].forEach((seconds, index) => {
    const n = index + 1;
    db.insert(storyboards)
      .values({
        id: `sb_${n}`,
        projectId: "prj_1",
        scriptEpisodeId: "ep_1",
        episode: 1,
        order: n,
        sceneNo: 1,
        durationSec: seconds,
        videoDesc: {
          scene: "画室",
          soundEffects: [{ text: "风扇嗡鸣", category: "amb.fan_hum" }],
        },
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(videoTracks)
      .values({
        id: `trk_${n}`,
        projectId: "prj_1",
        scriptEpisodeId: "ep_1",
        storyboardId: `sb_${n}`,
        order: n,
        aspectRatio: "16:9",
        selectedCandidateId: `cand_${n}`,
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
    db.insert(mediaCandidates)
      .values({
        id: `cand_${n}`,
        projectId: "prj_1",
        targetKind: "video_track",
        targetId: `trk_${n}`,
        mediaKind: "video_composite",
        filePath: `/virtual/${n}.mp4`,
        state: "succeeded",
        selected: true,
        selectedAt: 1,
        createdAt: 1,
      })
      .run();
    const gate = createOrReuseDeliveryGateRun(db, VOICE_CONTEXT, {
      candidateKind: "media_candidate",
      candidateId: `cand_${n}`,
      policyVersion: "delivery-v1",
      sourceFingerprint: `source-${n}`,
    });
    if (!gate.ok) throw new Error(gate.message);
    recordDeliveryGateResult(db, VOICE_CONTEXT, gate.value.id, {
      checkSource: "spec",
      checkId: "timeline-ready",
      status: "pass",
      ruleSource: "test",
    });
    setDeliveryGateRunStatus(db, VOICE_CONTEXT, gate.value.id, "pass");
    items.push({
      scriptEpisodeId: "ep_1",
      videoTrackId: `trk_${n}`,
      selectedCompositeId: `cand_${n}`,
      inMs: 0,
      outMs: seconds * 1000,
      gateRunIds: [gate.value.id],
    });
  });
  return { db, items };
}

let counter = 0;
function addEntry(db: VoiceTestDb, category: string, durationMs: number) {
  counter += 1;
  const result = registerSoundEntry(db, VOICE_CONTEXT, {
    mediaVersionId: seedAudioVersion(db, dataRoot, `freeze_${counter}`),
    layer: "ambient",
    category,
    source: "user_recorded",
    license: { kind: "own", declaredByUserId: "usr_1", declaredAt: 1 },
    durationMs,
    loopable: true,
  });
  if (!result.ok) throw new Error(result.message);
  return result.value;
}

const preview = (seed: ReturnType<typeof fixture>, items = seed.items) =>
  previewDeliveryTimeline(seed.db, VOICE_CONTEXT, {
    timelineKey: "audio-freeze",
    aspectRatio: "16:9",
    locale: "zh-CN",
    items,
  });

describe("预览时冻结分层音频", () => {
  it("条目没带 audio：素材库有条目就冻结环境床（同场景床偏移按累计时间推进）", () => {
    const seed = fixture();
    const fan = addEntry(seed.db, "amb.fan_hum", 30_000);

    const result = preview(seed);

    if (!result.ok) throw new Error(result.message);
    const [first, second] = result.value.items;
    expect(first?.audio).toMatchObject({ ambient: { entryId: fan.id, offsetMs: 0, gainDb: 4 } });
    expect(second?.audio).toMatchObject({ ambient: { entryId: fan.id, offsetMs: 5000 } });
  });

  it("冻结之后素材库再增条目不让时间线变 stale；同 key 同输入复用同一份（20 轮，条目 id 随机）", () => {
    for (let round = 0; round < 20; round += 1) {
      const seed = fixture();
      addEntry(seed.db, "amb.fan_hum", 30_000);
      const first = preview(seed);
      if (!first.ok) throw new Error(first.message);

      addEntry(seed.db, "amb.fan_hum", 40_000);
      addEntry(seed.db, "amb.room_tone", 30_000);

      const snapshot = getDeliveryTimeline(seed.db, VOICE_CONTEXT, first.value.timeline.id);
      expect(snapshot.ok && snapshot.value.stale, `round ${round}`).toBe(false);
      const again = preview(seed);
      expect(again.ok && again.reused, `round ${round}`).toBe(true);
    }
  });

  it("显式给了 audio 的条目原样保留；素材库为空时 audio 仍是空对象", () => {
    const empty = fixture();
    const emptyResult = preview(empty);
    if (!emptyResult.ok) throw new Error(emptyResult.message);
    expect(emptyResult.value.items.map((item) => item.audio)).toEqual([{}, {}]);

    const seed = fixture();
    addEntry(seed.db, "amb.fan_hum", 30_000);
    const explicit = preview(seed, [
      { ...seed.items[0]!, audio: { mix: "source" } },
      seed.items[1]!,
    ]);
    if (!explicit.ok) throw new Error(explicit.message);
    expect(explicit.value.items[0]?.audio).toEqual({ mix: "source" });
    expect(explicit.value.items[1]?.audio).toHaveProperty("ambient");
  });

  it("缺素材的警告冻结进 audio.qa", () => {
    const seed = fixture();
    addEntry(seed.db, "amb.room_tone", 30_000);

    const result = preview(seed);

    if (!result.ok) throw new Error(result.message);
    const warnings = (result.value.items[0]?.audio as { qa?: { warnings: { code: string }[] } }).qa
      ?.warnings;
    expect(warnings?.map((w) => w.code)).toEqual(["bed_missing"]);
  });
});
