import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AudioPlan } from "./productionAudio";
import { prepareAudio } from "./productionAudio";
import type { CreativePlan } from "@markartland/shared";
import { clearDeliveryMediaProbeCache } from "./productionQualityService";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "audio-test-"));
  clearDeliveryMediaProbeCache();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function makePlan(overrides?: Partial<CreativePlan>): CreativePlan {
  return {
    format: "creative_plan_v1",
    schemaVersion: 1,
    projectId: "proj_1",
    planId: "plan_1",
    revision: 1,
    scenario: "comic_drama",
    brief: {
      idea: "Test drama",
      goal: "Tell a story",
      contentLocale: "zh-CN",
      source: { kind: "idea" },
      constraints: [],
    },
    story: {
      scenes: [
        {
          id: "scene_1",
          summary: "Opening scene",
          lines: [
            { id: "line_1", speakerCharacterId: "char_1", text: "Hello world" },
            { id: "line_2", speakerCharacterId: "char_2", text: "Hi there" },
          ],
        },
      ],
    },
    facts: [],
    anchors: [],
    shots: [],
    groups: [],
    deliverables: [],
    ...overrides,
  } as unknown as CreativePlan;
}

function makeAudioPlan(overrides?: Partial<AudioPlan>): AudioPlan {
  return {
    lines: [
      { lineId: "line_1", speakerId: "char_1", text: "Hello world", language: "en" },
      { lineId: "line_2", speakerId: "char_2", text: "Hi there", language: "en" },
    ],
    musicTracks: [],
    ...overrides,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function makeCandidate(overrides?: Partial<Record<string, unknown>>): any {
  return {
    candidateId: randomUUID(),
    mediaType: "video",
    contentHash: "candidate_hash_001",
    location: { kind: "local_path", value: join(tmpDir, "test_media.mp4") },
    durationMs: 5000,
    widthPx: 1920,
    heightPx: 1080,
    hasAudio: true,
    ...overrides,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function makeAudioCandidate(overrides?: Partial<Record<string, unknown>>): any {
  return {
    candidateId: randomUUID(),
    mediaType: "audio",
    contentHash: "audio_hash_001",
    location: { kind: "local_path", value: join(tmpDir, "tts_audio.wav") },
    durationMs: 3000,
    widthPx: undefined,
    heightPx: undefined,
    hasAudio: true,
    ...overrides,
  };
}

function writeMinimalWav(filename: string): string {
  const filePath = join(tmpDir, filename);
  const sampleRate = 8000;
  const numSamples = sampleRate; // 1 second
  const dataSize = numSamples * 2;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataSize, 40);
  const audioData = Buffer.alloc(dataSize, 0);
  writeFileSync(filePath, Buffer.concat([header, audioData]));
  return filePath;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("prepareAudio", () => {
  it("should reject missing plan", async () => {
    const audioPlan = makeAudioPlan();
    const candidates = [makeCandidate()];
    const result = await prepareAudio(
      null as unknown as CreativePlan,
      audioPlan,
      candidates,
    );
    expect(result.ok).toBe(false);
  });

  it("should reject missing audio plan", async () => {
    const plan = makePlan();
    const candidates = [makeCandidate()];
    const result = await prepareAudio(
      plan,
      null as unknown as AudioPlan,
      candidates,
    );
    expect(result.ok).toBe(false);
  });

  it("should reject empty candidates", async () => {
    const plan = makePlan();
    const audioPlan = makeAudioPlan();
    const result = await prepareAudio(plan, audioPlan, []);
    expect(result.ok).toBe(false);
  });

  it("should use native audio from video candidates when available", async () => {
    const plan = makePlan();
    const audioPlan = makeAudioPlan({
      lines: [
        { lineId: "line_1", speakerId: "char_1", text: "Hello world", language: "en" },
      ],
    });
    const candidate = makeCandidate({ hasAudio: true });
    const result = await prepareAudio(plan, audioPlan, [candidate]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.artifacts.audioTracks.length).toBeGreaterThanOrEqual(1);
      expect(result.value.artifacts.subtitles.length).toBe(1);
      expect(result.value.artifacts.audioTracks[0]?.trackId).toContain("native_");
      expect(result.value.gaps.length).toBe(0);
    }
  });

  it("should use TTS audio from audio candidates when native video audio is not available", async () => {
    const wavPath = writeMinimalWav("tts_audio.wav");
    const plan = makePlan();
    const audioPlan = makeAudioPlan({
      lines: [
        { lineId: "line_1", speakerId: "char_1", text: "Hello world", language: "en" },
      ],
    });
    const videoCandidate = makeCandidate({ hasAudio: false });
    const audioCandidate = makeAudioCandidate({
      location: { kind: "local_path", value: wavPath },
    });
    const result = await prepareAudio(plan, audioPlan, [videoCandidate, audioCandidate]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const ttsTracks = result.value.artifacts.audioTracks.filter(
        (t) => t.trackId.startsWith("tts_"),
      );
      expect(ttsTracks.length).toBeGreaterThanOrEqual(1);
    }
  });

  it("should report gap when neither native audio nor TTS is available", async () => {
    const plan = makePlan();
    const audioPlan = makeAudioPlan({
      lines: [
        { lineId: "line_1", speakerId: "char_1", text: "Hello world", language: "en" },
      ],
    });
    const videoCandidate = makeCandidate({ hasAudio: false });
    const result = await prepareAudio(plan, audioPlan, [videoCandidate]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.gaps.length).toBeGreaterThanOrEqual(1);
      expect(result.value.gaps[0]?.kind).toBe("missing_native_audio");
      expect(result.value.gaps[0]?.lineId).toBe("line_1");
    }
  });

  it("should produce subtitle cues with correct timing alignment", async () => {
    const plan = makePlan();
    const audioPlan = makeAudioPlan({
      lines: [
        { lineId: "line_1", speakerId: "char_1", text: "Hello world", language: "en" },
        { lineId: "line_2", speakerId: "char_2", text: "Hi there", language: "en" },
      ],
    });
    const candidate = makeCandidate({ hasAudio: true });
    const result = await prepareAudio(plan, audioPlan, [candidate]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const { subtitles } = result.value.artifacts;
      expect(subtitles.length).toBe(2);

      // Line 1 should come before line 2
      expect(subtitles[0]?.startMs).toBeGreaterThanOrEqual(0);
      expect(subtitles[1]?.startMs).toBeGreaterThanOrEqual(subtitles[0]?.endMs ?? 0);

      // Each subtitle should have reasonable duration
      for (const sub of subtitles) {
        expect(sub.endMs - sub.startMs).toBeGreaterThanOrEqual(800);
        expect(sub.endMs - sub.startMs).toBeLessThanOrEqual(6000);
      }
    }
  });

  it("should handle music tracks from provided sources", async () => {
    const wavPath = writeMinimalWav("bgm_music.wav");
    const plan = makePlan();
    const audioPlan = makeAudioPlan({
      lines: [],
      musicTracks: [
        { trackId: "bgm_1", kind: "bgm", source: wavPath, durationMs: 3000 },
      ],
    });
    const candidate = makeCandidate({ hasAudio: true });
    const result = await prepareAudio(plan, audioPlan, [candidate]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const bgmTrack = result.value.artifacts.audioTracks.find((t) => t.trackId === "bgm_1");
      expect(bgmTrack).toBeDefined();
      expect(bgmTrack?.path).toBe(wavPath);
    }
  });

  it("should report gap for music track with missing source", async () => {
    const plan = makePlan();
    const audioPlan = makeAudioPlan({
      lines: [],
      musicTracks: [
        { trackId: "bgm_1", kind: "bgm", source: join(tmpDir, "nonexistent.mp3"), durationMs: 3000 },
      ],
    });
    const candidate = makeCandidate({ hasAudio: true });
    const result = await prepareAudio(plan, audioPlan, [candidate]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.gaps.length).toBeGreaterThanOrEqual(1);
      expect(result.value.gaps.some((g) => g.kind === "music_track_missing")).toBe(true);
    }
  });

  it("should report gap for music track with no source specified", async () => {
    const plan = makePlan();
    const audioPlan = makeAudioPlan({
      lines: [],
      musicTracks: [
        { trackId: "bgm_1", kind: "bgm", durationMs: 3000 },
      ],
    });
    const candidate = makeCandidate({ hasAudio: true });
    const result = await prepareAudio(plan, audioPlan, [candidate]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.gaps.some((g) => g.trackId === "bgm_1")).toBe(true);
    }
  });

  it("should return clear gaps when entirely missing audio capability", async () => {
    const plan = makePlan();
    const audioPlan = makeAudioPlan({
      lines: [
        { lineId: "line_1", speakerId: "char_1", text: "No audio available", language: "en" },
      ],
    });
    const candidate = makeCandidate({ hasAudio: false, mediaType: "image" });
    const result = await prepareAudio(plan, audioPlan, [candidate]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      // Should have a gap and subtitles but no audio tracks
      expect(result.value.gaps.length).toBeGreaterThanOrEqual(1);
      // Subtitles should still be produced even without audio
      expect(result.value.artifacts.subtitles.length).toBe(1);
    }
  });

  it("should handle multiple candidates and pick the right ones", async () => {
    const wavPath = writeMinimalWav("tts_test.wav");
    const plan = makePlan();
    const audioPlan = makeAudioPlan({
      lines: [
        { lineId: "line_1", speakerId: "char_1", text: "First line", language: "en" },
        { lineId: "line_2", speakerId: "char_2", text: "Second line", language: "en" },
      ],
    });
    const videoCandidate = makeCandidate({ hasAudio: false, candidateId: "vid_1" });
    const audioCandidate = makeAudioCandidate({
      candidateId: "aud_1",
      location: { kind: "local_path", value: wavPath },
    });
    const result = await prepareAudio(plan, audioPlan, [videoCandidate, audioCandidate]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      // Line 1 has no native audio but TTS available
      expect(result.value.artifacts.audioTracks.length).toBeGreaterThanOrEqual(1);
      expect(result.value.artifacts.subtitles.length).toBe(2);
    }
  });

  it("should produce subtitles with correct text content", async () => {
    const plan = makePlan();
    const audioPlan = makeAudioPlan({
      lines: [
        { lineId: "line_1", speakerId: "char_1", text: "Specific subtitle text", language: "en" },
      ],
    });
    const candidate = makeCandidate({ hasAudio: true });
    const result = await prepareAudio(plan, audioPlan, [candidate]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.artifacts.subtitles[0]?.text).toBe("Specific subtitle text");
      expect(result.value.artifacts.subtitles[0]?.lineId).toBe("line_1");
    }
  });
});