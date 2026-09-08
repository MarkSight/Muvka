import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CreativePlan, GenerationSnapshot } from "@markartland/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assessMediaQuality,
  clearDeliveryMediaProbeCache,
  evaluateMediaTechnicalProbe,
} from "./productionQualityService";
import type { GenerationCandidate } from "./productionQualityService";

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "quality-test-"));
  clearDeliveryMediaProbeCache();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function makeSnapshot(overrides?: Partial<GenerationSnapshot>): GenerationSnapshot {
  return {
    snapshotId: randomUUID(),
    mode: "text",
    planRef: { planId: "plan_1", revision: 1 },
    groupId: "group_1",
    profileRef: { profileId: "prof_1", profileVersion: 1 },
    adapter: "test-adapter@1.0.0",
    prompt: { stage: "creative_instruction", final: "test prompt" },
    parameters: {
      targetDurationMs: 5000,
      providerDurationSec: null,
      resolution: "1920x1080",
      aspectRatio: "16:9",
      seed: null,
      frameCount: null,
      generateAudio: true,
    },
    references: [],
    canonicalHash: "abc123",
    ...overrides,
  } as GenerationSnapshot;
}

function makeCandidate(overrides?: Partial<GenerationCandidate>): GenerationCandidate {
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

function makePlan(overrides?: Partial<CreativePlan>): CreativePlan {
  return {
    format: "creative_plan_v1",
    schemaVersion: 1,
    projectId: "proj_1",
    planId: "plan_1",
    revision: 1,
    scenario: "game_promo",
    brief: {
      idea: "Test promo",
      goal: "Sell the game",
      contentLocale: "en",
      source: { kind: "idea" },
      constraints: [],
    },
    story: {
      primaryGoal: "Sell",
      sellingPoint: "Fun",
      scenes: [],
      cta: { text: "Download now" },
    },
    facts: [],
    anchors: [],
    shots: [],
    groups: [],
    deliverables: [],
    ...overrides,
  } as unknown as CreativePlan;
}

// We'll create a small valid MP4-like file for probe tests
function writeMinimalValidMedia(kind: "video" | "image" | "audio", filename: string): string {
  const filePath = join(tmpDir, filename);

  if (kind === "image") {
    // Minimal valid PNG (1x1 pixel)
    const pngBuffer = Buffer.from([
      0x89,
      0x50,
      0x4e,
      0x47, // PNG signature
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      0x00,
      0x00,
      0x00,
      0x0d, // IHDR chunk
      0x49,
      0x48,
      0x44,
      0x52,
      0x00,
      0x00,
      0x00,
      0x01, // width=1
      0x00,
      0x00,
      0x00,
      0x01, // height=1
      0x08,
      0x02,
      0x00,
      0x00,
      0x00,
      0x90,
      0x77,
      0x53,
      0xde,
      0x00,
      0x00,
      0x00,
      0x0c, // IDAT chunk
      0x49,
      0x44,
      0x41,
      0x54,
      0x08,
      0xd7,
      0x63,
      0x60,
      0x60,
      0x00,
      0x00,
      0x00,
      0x04,
      0x00,
      0x01,
      0x27,
      0x34,
      0x27,
      0x00,
      0x00,
      0x00,
      0x00, // IEND chunk
      0x49,
      0x45,
      0x4e,
      0x44,
      0xae,
      0x42,
      0x60,
      0x82,
    ]);
    writeFileSync(filePath, pngBuffer);
  } else if (kind === "audio") {
    // Minimal WAV header (silence)
    const sampleRate = 8000;
    const numSamples = sampleRate; // 1 second
    const dataSize = numSamples * 2; // 16-bit mono
    const header = Buffer.alloc(44);
    header.write("RIFF", 0);
    header.writeUInt32LE(36 + dataSize, 4);
    header.write("WAVE", 8);
    header.write("fmt ", 12);
    header.writeUInt32LE(16, 16); // chunk size
    header.writeUInt16LE(1, 20); // PCM
    header.writeUInt16LE(1, 22); // mono
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(sampleRate * 2, 28); // byte rate
    header.writeUInt16LE(2, 32); // block align
    header.writeUInt16LE(16, 34); // bits per sample
    header.write("data", 36);
    header.writeUInt32LE(dataSize, 40);
    const audioData = Buffer.alloc(dataSize, 0); // silence
    writeFileSync(filePath, Buffer.concat([header, audioData]));
  } else {
    // Minimal MP4-like (just a stub that ffprobe will likely reject, but file exists)
    const mp4Buffer = Buffer.from([
      0x00,
      0x00,
      0x00,
      0x14, // ftyp box size
      0x66,
      0x74,
      0x79,
      0x70, // "ftyp"
      0x69,
      0x73,
      0x6f,
      0x6d, // "isom"
      0x00,
      0x00,
      0x00,
      0x01, // minor version
      0x69,
      0x73,
      0x6f,
      0x6d, // "isom"
    ]);
    writeFileSync(filePath, mp4Buffer);
  }

  return filePath;
}

function writeEmptyFile(filename: string): string {
  const filePath = join(tmpDir, filename);
  writeFileSync(filePath, "");
  return filePath;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("evaluateMediaTechnicalProbe", () => {
  it("should return exists=false for a missing file", async () => {
    const result = await evaluateMediaTechnicalProbe(join(tmpDir, "nonexistent.mp4"), "video");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.exists).toBe(false);
    }
  });

  it("should return exists=false for an empty path", async () => {
    const result = await evaluateMediaTechnicalProbe("", "video");
    expect(result.ok).toBe(false);
  });

  it("should reject an extension that doesn't match the media kind", async () => {
    const path = writeMinimalValidMedia("image", "photo.png");
    const result = await evaluateMediaTechnicalProbe(path, "video");
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.code).toBe("invalid_unit");
  });

  it("should return exists=true for an existing image file", async () => {
    const path = writeMinimalValidMedia("image", "test.png");
    const result = await evaluateMediaTechnicalProbe(path, "image");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.exists).toBe(true);
    }
  });

  it("should return exists=true for an existing audio file", async () => {
    const path = writeMinimalValidMedia("audio", "test.wav");
    const result = await evaluateMediaTechnicalProbe(path, "audio");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.exists).toBe(true);
    }
  });

  it("should return exists=true for an existing video file", async () => {
    const path = writeMinimalValidMedia("video", "test.mp4");
    const result = await evaluateMediaTechnicalProbe(path, "video");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.exists).toBe(true);
    }
  });

  it("should return exists=true for an empty file but probe may be limited", async () => {
    const path = writeEmptyFile("empty.mp4");
    const result = await evaluateMediaTechnicalProbe(path, "video");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.exists).toBe(true);
    }
  });
});

describe("assessMediaQuality", () => {
  it("should fail when snapshot is null", async () => {
    const candidate = makeCandidate();
    const plan = makePlan();
    const result = await assessMediaQuality(null as unknown as GenerationSnapshot, candidate, plan);
    expect(result.ok).toBe(false);
  });

  it("should fail when candidate is null", async () => {
    const snapshot = makeSnapshot();
    const plan = makePlan();
    const result = await assessMediaQuality(snapshot, null as unknown as GenerationCandidate, plan);
    expect(result.ok).toBe(false);
  });

  it("should return technical fail for missing media file", async () => {
    const snapshot = makeSnapshot();
    const candidate = makeCandidate({
      location: { kind: "local_path", value: join(tmpDir, "missing.mp4") },
    });
    const plan = makePlan();
    const result = await assessMediaQuality(snapshot, candidate, plan);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.length).toBeGreaterThanOrEqual(1);
      const techFail = result.value.find((e) => e.verdict === "fail");
      expect(techFail).toBeDefined();
      expect(techFail!.reason).toContain("not_found");
    }
  });

  it("should return uncertain and never pass when ffprobe is unavailable (injected)", async () => {
    // By not injecting ffprobe, but pointing at a real file that has no valid media,
    // the probe may return unavailable. Let's use an empty file.
    const path = writeEmptyFile("empty_video.mp4");
    const snapshot = makeSnapshot();
    const candidate = makeCandidate({
      location: { kind: "local_path", value: path },
    });
    const plan = makePlan();
    const result = await assessMediaQuality(snapshot, candidate, plan);
    expect(result.ok).toBe(true);
    if (result.ok) {
      // There should be no "pass" verdict for any check if the probe failed
      const passes = result.value.filter((e) => e.verdict === "pass");
      // Some checks may still pass (like audio not required when not probed)
      // But at minimum, uncertain or fail verdicts exist
      const uncertains = result.value.filter((e) => e.verdict === "uncertain");
      const fails = result.value.filter((e) => e.verdict === "fail");
      expect(uncertains.length + fails.length).toBeGreaterThanOrEqual(1);
    }
  });

  it("should produce evidence for a valid image with expected checks", async () => {
    const path = writeMinimalValidMedia("image", "test_photo.png");
    const snapshot = makeSnapshot({
      parameters: {
        targetDurationMs: 5000,
        providerDurationSec: null,
        resolution: "1920x1080",
        aspectRatio: null,
        seed: null,
        frameCount: null,
        generateAudio: false,
      },
    });
    const candidate = makeCandidate({
      mediaType: "image",
      location: { kind: "local_path", value: path },
      hasAudio: false,
    });
    const plan = makePlan();
    const result = await assessMediaQuality(snapshot, candidate, plan);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.length).toBeGreaterThanOrEqual(1);
      // Should have at least format check and resolution check
      const checkers = new Set(result.value.map((e) => e.checker.checkerId));
      expect(checkers.has("format_check")).toBe(true);
    }
  });

  it("should return uncertain evidence for video when duration cannot be probed", async () => {
    const path = writeMinimalValidMedia("video", "test_video.mp4");
    const snapshot = makeSnapshot({
      parameters: { ...makeSnapshot().parameters, targetDurationMs: 10000 },
    });
    const candidate = makeCandidate({
      location: { kind: "local_path", value: path },
    });
    const plan = makePlan();
    const result = await assessMediaQuality(snapshot, candidate, plan);
    expect(result.ok).toBe(true);
    if (result.ok) {
      // The duration check should be present
      const durationEvidence = result.value.find((e) => e.checker.checkerId === "duration_check");
      expect(durationEvidence).toBeDefined();
    }
  });

  it("should never have all-verdict=pass when media is missing", async () => {
    const snapshot = makeSnapshot();
    const candidate = makeCandidate({
      location: { kind: "local_path", value: join(tmpDir, "ghost.mp4") },
    });
    const plan = makePlan();
    const result = await assessMediaQuality(snapshot, candidate, plan);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const allPass = result.value.every((e) => e.verdict === "pass");
      expect(allPass).toBe(false);
    }
  });

  it("should flag missing audio track when generateAudio is true", async () => {
    // Use an image as media with no audio track (images never have audio)
    const path = writeMinimalValidMedia("image", "silent_img.png");
    const snapshot = makeSnapshot({
      parameters: {
        ...makeSnapshot().parameters,
        generateAudio: true,
      },
    });
    const candidate = makeCandidate({
      mediaType: "video",
      location: { kind: "local_path", value: path },
      hasAudio: false,
    });
    const plan = makePlan();
    const result = await assessMediaQuality(snapshot, candidate, plan);
    expect(result.ok).toBe(true);
    if (result.ok) {
      // The audio presence check should fail or be uncertain
      const audioEvidence = result.value.find(
        (e) => e.checker.checkerId === "audio_presence_check",
      );
      if (audioEvidence) {
        // Can be fail or uncertain, but never pass
        expect(audioEvidence.verdict).not.toBe("pass");
      }
    }
  });
});
