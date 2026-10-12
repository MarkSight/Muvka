/**
 * 音色 profile 的运行期辅助（D-403 / D-404 / D-409）：锚点质检解析与判定、待选锚点候选、确认定锚。
 *
 * 规格：
 *   1. ffmpeg 一次跑出时长、采样率、响度、真峰值与起始静音；解析不出关键字段返回 null，不编造数字。
 *   2. 质检判定：时长须在 5～30 s，真峰值不得削波，起始静音不能太长；不合格给稳定码，不自动截断。
 *   3. 确认定锚：把最近一条待选锚点候选落成媒体版本并让 profile 就绪（转写、语言、质检随之写入）；
 *      质检不合格或没有待选锚点的 profile 不能确认；已停用的不能确认。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { voiceProfiles } from "@markartland/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { VOICE_CONTEXT, makeVoiceDb, seedAudioVersion } from "./__fixtures__/voiceWorkerKit";
import { createVoiceProfile, retireVoiceProfile } from "./dataObjects/voiceProfileCommands";
import {
  anchorQaViolation,
  confirmVoiceProfileAnchor,
  parseAnchorQa,
  recordAnchorCandidate,
} from "./voiceProfileRuntime";

const dataRoot = mkdtempSync(join(tmpdir(), "voice-runtime-"));
const previousDataRoot = process.env.MARKARTLAND_DATA_DIR;
beforeAll(() => {
  process.env.MARKARTLAND_DATA_DIR = dataRoot;
});
afterAll(() => {
  if (previousDataRoot === undefined) delete process.env.MARKARTLAND_DATA_DIR;
  else process.env.MARKARTLAND_DATA_DIR = previousDataRoot;
  rmSync(dataRoot, { recursive: true, force: true });
});

const FFMPEG_STDERR = `
  Duration: 00:00:14.50, start: 0.000000, bitrate: 768 kb/s
    Stream #0:0: Audio: pcm_s16le ([1][0][0][0] / 0x0001), 48000 Hz, mono, s16, 768 kb/s
[silencedetect @ 0x1] silence_start: 0
[silencedetect @ 0x1] silence_end: 0.35 | silence_duration: 0.35
[silencedetect @ 0x1] silence_start: 9.2
[Parsed_ebur128_1 @ 0x2] Summary:

  Integrated loudness:
    I:         -19.8 LUFS
    Threshold: -29.8 LUFS

  Loudness range:
    LRA:         4.1 LU

  True peak:
    Peak:       -2.4 dBFS
`;

describe("parseAnchorQa", () => {
  it("从一次 ffmpeg 输出读出时长、采样率、响度、真峰值与起始静音", () => {
    expect(parseAnchorQa(FFMPEG_STDERR)).toEqual({
      durationMs: 14500,
      sampleRateHz: 48000,
      integratedLufs: -19.8,
      truePeakDb: -2.4,
      leadingSilenceMs: 350,
    });
  });

  it("开头没有静音段时起始静音为 0；缺关键字段返回 null", () => {
    const noSilence = FFMPEG_STDERR.replace("silence_start: 0\n", "silence_start: 3\n");

    expect(parseAnchorQa(noSilence)?.leadingSilenceMs).toBe(0);
    expect(parseAnchorQa("nothing useful here")).toBeNull();
  });
});

describe("anchorQaViolation", () => {
  const good = {
    durationMs: 14500,
    sampleRateHz: 48000,
    integratedLufs: -20,
    truePeakDb: -2,
    leadingSilenceMs: 100,
  };

  it("合格返回 null；过短 / 过长 / 削波 / 起始静音过长各有稳定码", () => {
    expect(anchorQaViolation(good)).toBeNull();
    expect(anchorQaViolation({ ...good, durationMs: 4000 })).toBe("voice_sample_too_short");
    expect(anchorQaViolation({ ...good, durationMs: 45000 })).toBe("voice_sample_too_long");
    expect(anchorQaViolation({ ...good, truePeakDb: 0.5 })).toBe("voice_anchor_clipped");
    expect(anchorQaViolation({ ...good, leadingSilenceMs: 3000 })).toBe(
      "voice_anchor_leading_silence",
    );
  });
});

describe("confirmVoiceProfileAnchor", () => {
  const qa = {
    durationMs: 14000,
    sampleRateHz: 48000,
    integratedLufs: -20,
    truePeakDb: -3,
    leadingSilenceMs: 50,
  };

  function draftWithCandidate(options: { qaOverride?: typeof qa } = {}) {
    const db = makeVoiceDb([]);
    const created = createVoiceProfile(db, VOICE_CONTEXT, {
      name: "设计 1",
      sourceKind: "designed",
      designInstructions: "温和的女声",
    });
    if (!created.ok) throw new Error(created.message);
    // 候选字节直接用已落盘的占位文件的 data ref。
    const versionId = seedAudioVersion(db, dataRoot, "candidate_src");
    const filePath = db.$client
      .prepare("SELECT data_ref FROM media_asset_versions WHERE id = ?")
      .get(versionId) as { data_ref: string };
    recordAnchorCandidate(db, {
      projectId: "prj_1",
      profileId: created.value.id,
      filePath: filePath.data_ref,
      transcript: "锚点转写文本",
      language: "Chinese",
      qa: options.qaOverride ?? qa,
      model: "Qwen3-TTS-12Hz-1.7B-VoiceDesign",
    });
    return { db, profileId: created.value.id };
  }

  it("落成媒体版本并让 profile 就绪，转写 / 语言 / 质检随之写入", () => {
    const { db, profileId } = draftWithCandidate();

    const confirmed = confirmVoiceProfileAnchor(db, VOICE_CONTEXT, profileId);

    expect(confirmed.ok).toBe(true);
    const row = db.select().from(voiceProfiles).where(eq(voiceProfiles.id, profileId)).get();
    expect(row).toMatchObject({
      state: "ready",
      anchorTranscript: "锚点转写文本",
      language: "Chinese",
      qa,
    });
    expect(row?.anchorMediaVersionId).toBeTruthy();
  });

  it("质检不合格的锚点不能确认", () => {
    const { db, profileId } = draftWithCandidate({ qaOverride: { ...qa, durationMs: 2000 } });

    const confirmed = confirmVoiceProfileAnchor(db, VOICE_CONTEXT, profileId);

    expect(confirmed).toMatchObject({
      ok: false,
      message: expect.stringContaining("voice_sample_too_short"),
    });
    expect(db.select().from(voiceProfiles).get()?.state).toBe("draft");
  });

  it("没有待选锚点候选、或已停用：不能确认", () => {
    const { db, profileId } = draftWithCandidate();
    const created = createVoiceProfile(db, VOICE_CONTEXT, {
      name: "空",
      sourceKind: "designed",
      designInstructions: "x",
    });
    if (!created.ok) throw new Error(created.message);

    expect(confirmVoiceProfileAnchor(db, VOICE_CONTEXT, created.value.id)).toMatchObject({
      ok: false,
      message: expect.stringContaining("voice_anchor_missing"),
    });

    retireVoiceProfile(db, VOICE_CONTEXT, profileId);
    expect(confirmVoiceProfileAnchor(db, VOICE_CONTEXT, profileId).ok).toBe(false);
  });
});
