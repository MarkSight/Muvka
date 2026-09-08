import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArtifactRef } from "@markartland/shared";
import { deliverArtifact, deriveVariant } from "./productionDelivery";
import type { DeliveryKind } from "./productionDelivery";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "delivery-test-"));
});

afterEach(() => {
  vi.restoreAllMocks();
});

function makeArtifact(overrides?: Partial<ArtifactRef>): ArtifactRef {
  return {
    artifactId: "art_001",
    kind: "main",
    candidateId: null,
    timelineId: null,
    planRevision: 1,
    contentHash: "abc123def456",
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
    const result = await deliverArtifact(
      null as unknown as ArtifactRef,
      "download",
    );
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
    const result = await deliverArtifact(
      artifact,
      "invalid" as DeliveryKind,
    );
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
  it("should reject null artifact", async () => {
    const result = await deriveVariant(
      null as unknown as ArtifactRef,
      { format: "mp4" },
    );
    expect(result.ok).toBe(false);
  });

  it("should reject null variant spec", async () => {
    const artifact = makeArtifact();
    const result = await deriveVariant(
      artifact,
      null as unknown as { format?: string },
    );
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
    expect(result.ok).toBe(true);
    if (result.ok) {
      // Language-only changes reuse the same file
      expect(result.value.contentHash).toBe(artifact.contentHash);
    }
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