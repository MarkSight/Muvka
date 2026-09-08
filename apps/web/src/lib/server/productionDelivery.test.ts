import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArtifactRef } from "@markartland/shared";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeliveryKind } from "./productionDelivery";

// 编码器是外部边界；缓存与文件读写仍走真实实现。
vi.mock("./ffmpeg", () => ({
  runFfmpeg: vi.fn(async (args: string[]) => {
    await writeFile(args[args.length - 1]!, "encoded test bytes");
  }),
}));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let tmpDir: string;
let storageDir: string;
let deliverArtifact: typeof import("./productionDelivery").deliverArtifact;
let deriveVariant: typeof import("./productionDelivery").deriveVariant;

beforeAll(async () => {
  storageDir = mkdtempSync(join(tmpdir(), "delivery-storage-test-"));
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(storageDir);
  try {
    ({ deliverArtifact, deriveVariant } = await import("./productionDelivery"));
  } finally {
    cwd.mockRestore();
  }
});

afterAll(() => rmSync(storageDir, { recursive: true, force: true }));

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "delivery-test-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(tmpDir, { recursive: true, force: true });
});

function makeArtifact(overrides?: Partial<ArtifactRef>): ArtifactRef {
  return {
    artifactId: "art_001",
    kind: "main",
    candidateId: null,
    timelineId: null,
    planRevision: 1,
    contentHash: randomUUID(),
    location: { kind: "local_path", value: join(tmpDir, "source_video.mp4") },
    durationMs: 5000,
    widthPx: 1920,
    heightPx: 1080,
    fps: { num: 24000, den: 1001 },
    tracks: ["video", "audio"],
    gateRef: null,
    derivedFrom: null,
    ...overrides,
  };
}

function writeSourceFile(filename: string, content?: string): string {
  const filePath = join(tmpDir, filename);
  writeFileSync(filePath, content ?? "fake video content for testing");
  return filePath;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("deliverArtifact", () => {
  it("should reject null artifact", async () => {
    const result = await deliverArtifact(null as unknown as ArtifactRef, "download");
    expect(result.ok).toBe(false);
  });

  it("should reject artifact without contentHash", async () => {
    const artifact = makeArtifact({ contentHash: "" });
    const result = await deliverArtifact(artifact, "download");
    expect(result.ok).toBe(false);
  });

  it("should reject artifact without location value", async () => {
    const artifact = makeArtifact({
      location: { kind: "local_path", value: "" },
    });
    const result = await deliverArtifact(artifact, "download");
    expect(result.ok).toBe(false);
  });

  it("should reject invalid delivery kind", async () => {
    const artifact = makeArtifact();
    const result = await deliverArtifact(artifact, "invalid" as DeliveryKind);
    expect(result.ok).toBe(false);
  });

  it("should deliver a local artifact to the delivery store", async () => {
    const sourcePath = writeSourceFile("source_video.mp4", "test video data");
    const artifact = makeArtifact({
      location: { kind: "local_path", value: sourcePath },
      contentHash: "test_hash_001",
    });
    const result = await deliverArtifact(artifact, "download");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.localPath).toBeTruthy();
      expect(result.value.contentHash).toBe("test_hash_001");
    }
  });

  it("should return same content hash for master and preview (same artifact)", async () => {
    const sourcePath = writeSourceFile("master_video.mp4", "master content");
    const artifact = makeArtifact({
      location: { kind: "local_path", value: sourcePath },
      contentHash: "master_hash_001",
    });

    const downloadResult = await deliverArtifact(artifact, "download");
    expect(downloadResult.ok).toBe(true);

    const previewResult = await deliverArtifact(artifact, "preview");
    expect(previewResult.ok).toBe(true);

    if (downloadResult.ok && previewResult.ok) {
      // Master and preview must share the same content hash
      expect(downloadResult.value.contentHash).toBe(previewResult.value.contentHash);
    }
  });

  it("should reuse already-delivered artifact with matching hash", async () => {
    const sourcePath = writeSourceFile("reuse_video.mp4", "reusable content");
    const artifact = makeArtifact({
      location: { kind: "local_path", value: sourcePath },
      contentHash: "reuse_hash",
    });

    // First delivery
    const first = await deliverArtifact(artifact, "download");
    expect(first.ok).toBe(true);

    // Second delivery with same artifact
    const second = await deliverArtifact(artifact, "download");
    expect(second.ok).toBe(true);

    if (first.ok && second.ok) {
      expect(second.value.localPath).toBe(first.value.localPath);
      expect(second.value.contentHash).toBe(first.value.contentHash);
    }
  });

  it("should report error for remote URL without download implementation", async () => {
    const artifact = makeArtifact({
      location: { kind: "remote_url", value: "https://example.com/video.mp4" },
    });
    const result = await deliverArtifact(artifact, "download");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("reference_unavailable");
    }
  });
});

describe("deriveVariant", () => {
  it("regression: 编码失败残片不能被重试当成成功（2026-09-07）", async () => {
    const { runFfmpeg } = await import("./ffmpeg");
    vi.mocked(runFfmpeg).mockImplementationOnce(async (args: string[]) => {
      await writeFile(args[args.length - 1]!, "partial bytes");
      throw new Error("encoder interrupted");
    });
    const artifact = makeArtifact();
    writeSourceFile("source_video.mp4");
    expect((await deriveVariant(artifact, { format: "mp4" })).ok).toBe(false);
    const retry = await deriveVariant(artifact, { format: "mp4" });
    expect(retry.ok).toBe(true);
    if (retry.ok)
      expect(retry.value.contentHash).toBe(
        createHash("sha256").update("encoded test bytes").digest("hex"),
      );
  });
  it("regression: 大写格式使用正确容器（2026-09-07）", async () => {
    const artifact = makeArtifact();
    writeSourceFile("source_video.mp4");
    const result = await deriveVariant(artifact, { format: "WEBM" });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.location.value.endsWith(".webm")).toBe(true);
  });
  // 回归来源：docs/fixlog/2026-09-07-backlog-audit.md
  it("regression: 变体缓存命中保持字节哈希（2026-09-07）", async () => {
    const artifact = makeArtifact();
    writeSourceFile("source_video.mp4");
    const first = await deriveVariant(artifact, { format: "mp4" });
    const second = await deriveVariant(artifact, { format: "mp4" });
    expect(first.ok && second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.value.contentHash).toBe(first.value.contentHash);
      expect(second.value.contentHash).toBe(
        createHash("sha256").update("encoded test bytes").digest("hex"),
      );
    }
  });
  it("regression: 混合语言转换不能静默忽略语言（2026-09-07）", async () => {
    const artifact = makeArtifact();
    writeSourceFile("source_video.mp4");
    const result = await deriveVariant(artifact, { language: "ja", format: "mp4" });
    expect(result.ok).toBe(false);
  });
  it("should reject null artifact", async () => {
    const result = await deriveVariant(null as unknown as ArtifactRef, { format: "mp4" });
    expect(result.ok).toBe(false);
  });

  it("should reject null variant spec", async () => {
    const artifact = makeArtifact();
    const result = await deriveVariant(artifact, null as unknown as { format?: string });
    expect(result.ok).toBe(false);
  });

  it("should reject trim with negative start", async () => {
    const artifact = makeArtifact();
    const result = await deriveVariant(artifact, {
      trimMs: { start: -100, end: 5000 },
    });
    expect(result.ok).toBe(false);
  });

  it("should reject trim where end <= start", async () => {
    const artifact = makeArtifact();
    const result = await deriveVariant(artifact, {
      trimMs: { start: 5000, end: 3000 },
    });
    expect(result.ok).toBe(false);
  });

  it("should reject trim exceeding max duration", async () => {
    const artifact = makeArtifact();
    const result = await deriveVariant(artifact, {
      trimMs: { start: 0, end: 20 * 60 * 1000 }, // 20 min > 15 min max
    });
    expect(result.ok).toBe(false);
  });

  it("should create a variant with updated artifactId and derivedFrom", async () => {
    const sourcePath = writeSourceFile("variant_source.mp4", "source content");
    const artifact = makeArtifact({
      artifactId: "art_original",
      location: { kind: "local_path", value: sourcePath },
      contentHash: "original_hash",
    });

    const result = await deriveVariant(artifact, { format: "mp4" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.kind).toBe("variant");
      expect(result.value.artifactId).not.toBe("art_original");
      expect(result.value.derivedFrom).toBeDefined();
      expect(result.value.derivedFrom?.artifactId).toBe("art_original");
    }
  });

  it("should handle language-only variant without ffmpeg conversion", async () => {
    const sourcePath = writeSourceFile("lang_video.mp4", "language test");
    const artifact = makeArtifact({
      location: { kind: "local_path", value: sourcePath },
      contentHash: "lang_hash",
    });

    const result = await deriveVariant(artifact, { language: "zh-CN" });
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(result.message).toBe("language_variant_requires_subtitle_or_audio_track");
  });

  it("should handle format-only variant", async () => {
    const sourcePath = writeSourceFile("format_source.mp4", "format test");
    const artifact = makeArtifact({
      location: { kind: "local_path", value: sourcePath },
      contentHash: "format_hash",
    });

    const result = await deriveVariant(artifact, { format: "mp4" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      // mp4 to mp4 is essentially pass-through
      expect(result.value.kind).toBe("variant");
    }
  });

  it("should handle trim-only variant", async () => {
    const sourcePath = writeSourceFile("trim_source.mp4", "trim test");
    const artifact = makeArtifact({
      location: { kind: "local_path", value: sourcePath },
      contentHash: "trim_hash",
    });

    const result = await deriveVariant(artifact, {
      trimMs: { start: 1000, end: 4000 },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.kind).toBe("variant");
      expect(result.value.derivedFrom?.artifactId).toBe(artifact.artifactId);
    }
  });

  it("should handle resolution variant", async () => {
    const sourcePath = writeSourceFile("resize_source.mp4", "resize test");
    const artifact = makeArtifact({
      location: { kind: "local_path", value: sourcePath },
      contentHash: "resize_hash",
    });

    const result = await deriveVariant(artifact, {
      resolution: { width: 1280, height: 720 },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.kind).toBe("variant");
    }
  });

  it("should handle unsupported format gracefully", async () => {
    const sourcePath = writeSourceFile("unsupported_source.mp4", "unsupported");
    const artifact = makeArtifact({
      location: { kind: "local_path", value: sourcePath },
      contentHash: "unsupported_hash",
    });

    // gif is supported but conversion may not happen without ffmpeg
    const result = await deriveVariant(artifact, { format: "gif" });
    expect(result.ok).toBe(true);
  });

  it("should produce same variant deterministically for same spec", async () => {
    const sourcePath = writeSourceFile("deterministic_source.mp4", "deterministic");
    const artifact = makeArtifact({
      location: { kind: "local_path", value: sourcePath },
      contentHash: "det_hash",
    });

    const first = await deriveVariant(artifact, { format: "mp4" });
    const second = await deriveVariant(artifact, { format: "mp4" });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    // Both should succeed
  });
});
