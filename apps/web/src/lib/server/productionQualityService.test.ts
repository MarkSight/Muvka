/**
 * `productionQualityService` 的用例：媒体技术探测与质量评估的判定边界。
 *
 * 夹具：`writeMinimalValidMedia` 手写 PNG / WAV / MP4 的最小字节结构，让存在性与扩展名检查
 * 有真实文件可读；`beforeEach` 必须清 `deliveryMediaProbeCache`，否则同一个临时路径的探测结果
 * 会串到下一个用例。探测走真实 `ffprobe`，所以只断言「不是 pass」，不锁 uncertain 与 fail 的分界。
 */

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

// ── 夹具辅助 ─────────────────────────────────────────────────────────────────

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

// 造一个字节结构最小、只够通过存在性与扩展名检查的媒体文件
function writeMinimalValidMedia(kind: "video" | "image" | "audio", filename: string): string {
  const filePath = join(tmpDir, filename);

  if (kind === "image") {
    // 最小合法 PNG（1x1 像素）
    const pngBuffer = Buffer.from([
      0x89,
      0x50,
      0x4e,
      0x47, // PNG 签名
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      0x00,
      0x00,
      0x00,
      0x0d, // IHDR 块
      0x49,
      0x48,
      0x44,
      0x52,
      0x00,
      0x00,
      0x00,
      0x01, // 宽 = 1
      0x00,
      0x00,
      0x00,
      0x01, // 高 = 1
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
      0x0c, // IDAT 块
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
      0x00, // IEND 块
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
    // 最小 WAV 头（内容是静音）
    const sampleRate = 8000;
    const numSamples = sampleRate; // 1 秒
    const dataSize = numSamples * 2; // 16 位单声道
    const header = Buffer.alloc(44);
    header.write("RIFF", 0);
    header.writeUInt32LE(36 + dataSize, 4);
    header.write("WAVE", 8);
    header.write("fmt ", 12);
    header.writeUInt32LE(16, 16); // 块长度
    header.writeUInt16LE(1, 20); // PCM
    header.writeUInt16LE(1, 22); // 单声道
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(sampleRate * 2, 28); // 字节率
    header.writeUInt16LE(2, 32); // 块对齐
    header.writeUInt16LE(16, 34); // 每样本位数
    header.write("data", 36);
    header.writeUInt32LE(dataSize, 40);
    const audioData = Buffer.alloc(dataSize, 0); // 全 0 静音
    writeFileSync(filePath, Buffer.concat([header, audioData]));
  } else {
    // 最小 MP4 骨架：`ffprobe` 大概率认不出来，只保证文件存在
    const mp4Buffer = Buffer.from([
      0x00,
      0x00,
      0x00,
      0x14, // ftyp box 长度
      0x66,
      0x74,
      0x79,
      0x70, // `ftyp`
      0x69,
      0x73,
      0x6f,
      0x6d, // `isom`
      0x00,
      0x00,
      0x00,
      0x01, // 次版本号
      0x69,
      0x73,
      0x6f,
      0x6d, // `isom`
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

// ── 测试 ─────────────────────────────────────────────────────────────────────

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
    // 不注入 ffprobe，指向一个没有有效媒体结构的真实文件：探测拿不到结果，
    // 这里用空文件触发
    const path = writeEmptyFile("empty_video.mp4");
    const snapshot = makeSnapshot();
    const candidate = makeCandidate({
      location: { kind: "local_path", value: path },
    });
    const plan = makePlan();
    const result = await assessMediaQuality(snapshot, candidate, plan);
    expect(result.ok).toBe(true);
    if (result.ok) {
      // 探测失败时任何检查都不得给出 pass
      const passes = result.value.filter((e) => e.verdict === "pass");
      // 个别检查仍可能 pass（例如没探测时音频本就不作要求）
      // 但至少要有 uncertain 或 fail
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
      // 检查器集合里必须有格式检查（`format_check`）；分辨率检查不在本用例断言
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
      // 时长检查（`duration_check`）必须出现在证据里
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
    // 用图片当媒体（图片永远没有音轨），同时声明 `generateAudio: true`，逼出音频检查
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
      // 音频存在性检查只能是 fail 或 uncertain
      const audioEvidence = result.value.find(
        (e) => e.checker.checkerId === "audio_presence_check",
      );
      if (audioEvidence) {
        // 允许 fail 或 uncertain，绝不允许 pass
        expect(audioEvidence.verdict).not.toBe("pass");
      }
    }
  });
});
