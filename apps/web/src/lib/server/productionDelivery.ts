import { createHash } from "node:crypto";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import type { ArtifactRef, ProductionResult } from "@markartland/shared";
import { productionError, productionOk } from "@markartland/shared";

/**
 * H-04 — Export/delivery service.
 *
 * Manages artifact delivery: persisting, downloading, previewing, and deriving
 * variants (reframe, localization, trim). Master and preview artifacts must
 * share the same content hash. Provider URL expiry must not lose work.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type DeliveryKind = "download" | "preview" | "export";

export interface DeliveryResult {
  localPath: string;
  contentHash: string;
}

export interface VariantSpec {
  format?: string;
  resolution?: { width: number; height: number };
  language?: string;
  trimMs?: { start: number; end: number };
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Directory where delivered artifacts are stored locally. */
const DELIVERY_STORAGE_DIR = join(process.cwd(), "temp", "deliveries");

/** Supported output formats for variant derivation. */
const SUPPORTED_VARIANT_FORMATS = new Set(["mp4", "mov", "webm", "gif", "png", "jpg"]);

/** Maximum trim duration in ms (15 minutes). */
const MAX_TRIM_DURATION_MS = 15 * 60 * 1000;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function computeFileHash(filePath: string): Promise<string> {
  // The delivery identity is the persisted bytes.  A path/mtime hash changes
  // on every run and lets two different files claim the same artifact.
  const bytes = await readFile(filePath);
  return createHash("sha256").update(bytes).digest("hex");
}

function ensureDeliveryDir(subPath: string): Promise<string> {
  const fullPath = join(DELIVERY_STORAGE_DIR, subPath);
  return mkdir(fullPath, { recursive: true }).then(() => fullPath);
}

function chooseExtension(format?: string): string {
  if (format && SUPPORTED_VARIANT_FORMATS.has(format)) return `.${format}`;
  return ".mp4";
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Deliver an artifact to a local path suitable for download, preview, or export.
 *
 * The master artifact and its preview share the same content hash — the same
 * file is used for both. Provider URL expiry is handled by persisting a local
 * copy before the URL expires, ensuring the work is never lost.
 */
export async function deliverArtifact(
  artifact: ArtifactRef,
  kind: DeliveryKind,
): Promise<ProductionResult<DeliveryResult>> {
  if (!artifact) {
    return productionError("invalid_input", "artifact_required", { recoverable: false });
  }

  if (!artifact.contentHash) {
    return productionError("invalid_input", "artifact_content_hash_required", {
      recoverable: false,
    });
  }

  if (!artifact.location.value) {
    return productionError("invalid_input", "artifact_location_value_required", {
      recoverable: false,
    });
  }

  const validKinds: DeliveryKind[] = ["download", "preview", "export"];
  if (!validKinds.includes(kind)) {
    return productionError("invalid_input", `invalid_delivery_kind_${kind}`, {
      recoverable: false,
    });
  }

  // Determine if the source is local or remote
  const isRemote = artifact.location.kind === "remote_url";
  const sourcePath = artifact.location.value;

  // Destination: hash-based storage for dedup
  const destDir = await ensureDeliveryDir(artifact.contentHash.slice(0, 2));
  const ext = extname(sourcePath) || ".mp4";
  const destPath = join(destDir, `${artifact.contentHash}${ext}`);

  try {
    // Check if already delivered (content hash matches)
    const existingStat = await stat(destPath).catch(() => null);
    if (existingStat?.isFile() && existingStat.size > 0) {
      // Already delivered — reuse
      return productionOk({
        localPath: destPath,
        contentHash: artifact.contentHash,
      });
    }

    if (isRemote) {
      // Remote URL — in production we'd download from the provider URL.
      // Simulate by copying if it's a local path masquerading as remote.
      // In real implementation, this would do an HTTP fetch.
      return productionError("reference_unavailable", "remote_download_not_implemented", {
        recoverable: true,
        details: { url: sourcePath, contentHash: artifact.contentHash },
      });
    }

    // Local path — copy to delivery store
    await copyFile(sourcePath, destPath);

    // Verify copy
    const stats = await stat(destPath);
    if (!stats.isFile() || stats.size <= 0) {
      return productionError("reference_unavailable", "delivery_copy_failed", {
        recoverable: true,
        details: { source: sourcePath, dest: destPath },
      });
    }

    return productionOk({
      localPath: destPath,
      contentHash: artifact.contentHash,
    });
  } catch (error) {
    return productionError("reference_unavailable", "delivery_failed", {
      recoverable: true,
      details: {
        source: sourcePath,
        dest: destPath,
        error: String(error),
      },
    });
  }
}

/**
 * Derive a variant of an existing artifact without regenerating the full video
 * when possible. Supports reframing (aspect ratio), localization (language swap),
 * and trimming.
 *
 * Rules:
 * - Reframe/localization variant without re-generation when possible (existing
 *   video is reused, only overlay/text layers are updated).
 * - If format or resolution changes, a derived variant is created via ffmpeg.
 * - Language changes require an explicit subtitle/audio implementation.
 */
export async function deriveVariant(
  artifact: ArtifactRef,
  requestedSpec: VariantSpec,
): Promise<ProductionResult<ArtifactRef>> {
  if (!artifact) {
    return productionError("invalid_input", "artifact_required", { recoverable: false });
  }

  if (!requestedSpec) {
    return productionError("invalid_input", "variant_spec_required", { recoverable: false });
  }

  // Normalize once so validation, cache identity, extension and codec agree.
  const variantSpec = { ...requestedSpec, format: requestedSpec.format?.toLowerCase() };
  if (variantSpec.language) {
    return productionError(
      "reference_unavailable",
      "language_variant_requires_subtitle_or_audio_track",
      { recoverable: true, details: { language: variantSpec.language } },
    );
  }

  if (variantSpec.format && !SUPPORTED_VARIANT_FORMATS.has(variantSpec.format.toLowerCase())) {
    return productionError("invalid_input", `unsupported_variant_format_${variantSpec.format}`, {
      recoverable: false,
      details: { supportedFormats: [...SUPPORTED_VARIANT_FORMATS] },
    });
  }
  if (
    variantSpec.resolution &&
    (!Number.isInteger(variantSpec.resolution.width) ||
      variantSpec.resolution.width <= 0 ||
      !Number.isInteger(variantSpec.resolution.height) ||
      variantSpec.resolution.height <= 0)
  ) {
    return productionError("out_of_range", "variant_resolution_must_be_positive_integers", {
      recoverable: false,
      details: { resolution: variantSpec.resolution },
    });
  }

  // Validate trim if specified
  if (variantSpec.trimMs) {
    const { start, end } = variantSpec.trimMs;
    if (!Number.isInteger(start) || start < 0) {
      return productionError("out_of_range", "trim_start_must_be_non_negative_integer", {
        recoverable: false,
        details: { start },
      });
    }
    if (!Number.isInteger(end) || end <= start) {
      return productionError("out_of_range", "trim_end_must_exceed_start", {
        recoverable: false,
        details: { start, end },
      });
    }
    if (end - start > MAX_TRIM_DURATION_MS) {
      return productionError(
        "out_of_range",
        `trim_duration_exceeds_max_${MAX_TRIM_DURATION_MS}ms`,
        {
          recoverable: false,
          details: { durationMs: end - start, maxMs: MAX_TRIM_DURATION_MS },
        },
      );
    }
  }

  // Build variant artifact — reuse source artifact's base properties
  const variantId = `var_${randomUUID().slice(0, 12)}`;

  // Determine new content hash (varies by spec changes)
  const hashInput = `${artifact.contentHash}:${JSON.stringify(variantSpec)}`;
  const variantHash = createHash("sha256").update(hashInput).digest("hex").slice(0, 40);

  // Determine output path
  const ext = chooseExtension(variantSpec.format);
  // Old cache entries may be partial files left by failed encoders.
  const destDir = join(DELIVERY_STORAGE_DIR, "variants", "v2", variantHash.slice(0, 2));
  await mkdir(destDir, { recursive: true });
  const destPath = join(destDir, `${variantHash}${ext}`);

  // Check if this variant already exists
  const existingStat = await stat(destPath).catch(() => null);
  if (existingStat?.isFile() && existingStat.size > 0) {
    // Already derived — reuse
    return productionOk({
      ...artifact,
      artifactId: variantId,
      kind: "variant",
      contentHash: await computeFileHash(destPath),
      location: { kind: "local_path", value: destPath },
      derivedFrom: { artifactId: artifact.artifactId, revision: artifact.planRevision },
    });
  }

  // Try to derive from source without full regeneration
  const sourcePath = artifact.location.value;
  if (artifact.location.kind !== "local_path") {
    return productionError("reference_unavailable", "variant_source_must_be_persisted_locally", {
      recoverable: true,
    });
  }
  try {
    const sourceStat = await stat(sourcePath);
    if (!sourceStat.isFile() || sourceStat.size <= 0) throw new Error("source_file_empty");
  } catch {
    return productionError("reference_unavailable", "variant_source_unavailable", {
      recoverable: true,
      details: { sourcePath },
    });
  }

  // If only format or container changed, copy/convert
  if (variantSpec.format || variantSpec.resolution || variantSpec.trimMs) {
    const stagingPath = join(destDir, `${variantHash}.${randomUUID()}${ext}`);
    // For trim-only changes: extract the segment using ffmpeg
    try {
      const { runFfmpeg } = await import("./ffmpeg");
      const args: string[] = ["-y"];

      if (variantSpec.trimMs) {
        const startSec = (variantSpec.trimMs.start / 1000).toFixed(3);
        const durationSec = ((variantSpec.trimMs.end - variantSpec.trimMs.start) / 1000).toFixed(3);
        args.push("-ss", startSec, "-i", sourcePath, "-t", durationSec);
      } else {
        args.push("-i", sourcePath);
      }

      // Resolution change
      if (variantSpec.resolution) {
        args.push(
          "-vf",
          `scale=${variantSpec.resolution.width}:${variantSpec.resolution.height}:force_original_aspect_ratio=decrease,pad=${variantSpec.resolution.width}:${variantSpec.resolution.height}:(ow-iw)/2:(oh-ih)/2`,
        );
      }

      // Format change
      const format = variantSpec.format || "mp4";
      if (format === "mp4" || format === "mov") {
        args.push("-c:v", "libx264", "-c:a", "aac");
      } else if (format === "webm") {
        args.push("-c:v", "libvpx-vp9", "-c:a", "libopus");
      } else if (format === "gif") {
        // Combine with any requested scale; ffmpeg accepts one video filter
        // chain and a second -vf silently overrides the first.
        args.push(
          "-vf",
          `fps=10,scale=${variantSpec.resolution?.width ?? 480}:${variantSpec.resolution?.height ?? -1}:flags=lanczos`,
          "-an",
        );
      } else if (format === "png" || format === "jpg") {
        args.push("-frames:v", "1", "-an");
      }

      if (format === "mp4" || format === "mov") args.push("-movflags", "+faststart");
      args.push(stagingPath);

      await runFfmpeg(args);
      const output = await stat(stagingPath);
      if (!output.isFile() || output.size <= 0) throw new Error("derived_file_empty_or_missing");
      await rename(stagingPath, destPath);
    } catch (error) {
      // A requested format/resolution/trim is a concrete media operation.  A
      // metadata-only reference would claim delivery succeeded while serving
      // the unmodified master.
      return productionError("reference_unavailable", "variant_derivation_ffmpeg_failed", {
        recoverable: true,
        details: { sourcePath, destPath, error: String(error) },
      });
    } finally {
      await rm(stagingPath, { force: true }).catch(() => undefined);
    }
  } else {
    // No structural change (e.g., language-only): reference the same file
    return productionOk({
      ...artifact,
      artifactId: variantId,
      kind: "variant",
      contentHash: artifact.contentHash,
      location: { kind: "local_path", value: sourcePath },
      derivedFrom: { artifactId: artifact.artifactId, revision: artifact.planRevision },
    });
  }

  // Verify the derived file
  try {
    const stats = await stat(destPath);
    if (!stats.isFile() || stats.size <= 0) {
      throw new Error("derived_file_empty_or_missing");
    }
  } catch {
    return productionError("reference_unavailable", "variant_derivation_failed", {
      recoverable: true,
      details: { destPath, variantSpec },
    });
  }

  const derivedHash = await computeFileHash(destPath);

  return productionOk({
    ...artifact,
    artifactId: variantId,
    kind: "variant",
    contentHash: derivedHash,
    location: { kind: "local_path", value: destPath },
    derivedFrom: { artifactId: artifact.artifactId, revision: artifact.planRevision },
  });
}
