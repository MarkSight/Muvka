/**
 * 交付与变体派生（H-04）：把产物落成本地副本供下载/预览/导出，并按规格派生出新版本。
 *
 * 数据通道：上游渲染产物（`ArtifactRef`）→ 本模块落到交付目录或调用 ffmpeg 转码 →
 * 新的 `ArtifactRef`（`kind: "variant"`）→ 下载/预览/导出。
 * 不变量：
 *   1. 交付身份是**持久化字节**的 sha256，不是路径或 mtime；母版与预览共用同一份文件，
 *      因此内容 hash 必须一致。
 *   2. 变体编码先写临时文件、成功后再 `rename` 发布；失败残片不得被下一次重试当成成品复用
 *      （见 docs/fixlog/20260907-backlog-audit.md）。
 * 存储：交付目录是进程 cwd 下的 `temp/deliveries`，不是 Data Root；测试用 mock `process.cwd()`
 * 把它指到临时目录。
 * 遗留：`remote_url` 交付未实现，遇到就走 `reference_unavailable`；本文件目前只有
 * `productionDelivery.test.ts` 引用，E-06 链路的渲染交付走 `productionRender.renderDelivery`。
 *
 * History: 2026-09-07 变体缓存命中返回规格 hash、失败残片被重试复用、大写格式生成错误容器、
 * 语言转换被静默忽略 → 统一修正；见 docs/fixlog/20260907-backlog-audit.md。
 */

import { createHash } from "node:crypto";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import type { ArtifactRef, ProductionResult } from "@markartland/shared";
import { productionError, productionOk } from "@markartland/shared";

// ── 类型 ─────────────────────────────────────────────────────────────────────

/** 交付用途标签；目前三种用途共用同一套落盘逻辑，只是语义区分。 */
export type DeliveryKind = "download" | "preview" | "export";

/** 一次交付的结果。 */
export interface DeliveryResult {
  /** 交付库里的宿主文件系统路径。 */
  localPath: string;
  /** 产物内容 hash（沿用传入产物的 hash），不是副本文件重新算的值。 */
  contentHash: string;
}

/** 变体规格；字段缺省表示不改这一项。 */
export interface VariantSpec {
  /** 目标容器或图片格式，大小写不敏感；取值见 `SUPPORTED_VARIANT_FORMATS`。 */
  format?: string;
  /** 目标分辨率，单位 px，必须是正整数。 */
  resolution?: { width: number; height: number };
  /** 目标语言；当前一律拒绝，见 {@link deriveVariant}。 */
  language?: string;
  /** 裁剪区间，单位 ms，半开区间 `[start, end)`，长度上限 15 分钟。 */
  trimMs?: { start: number; end: number };
}

// ── 常量 ─────────────────────────────────────────────────────────────────────

/** 交付库根目录：进程 cwd 下的 `temp/deliveries`，按内容 hash 前两位分桶存放。 */
const DELIVERY_STORAGE_DIR = join(process.cwd(), "temp", "deliveries");

/** 变体允许的目标格式：前四个是容器，后两个是单帧图片。 */
const SUPPORTED_VARIANT_FORMATS = new Set(["mp4", "mov", "webm", "gif", "png", "jpg"]);

/** 单次裁剪的时长上限，单位 ms（15 分钟）；超过说明规格写错了而不是要剪长片。 */
const MAX_TRIM_DURATION_MS = 15 * 60 * 1000;

// ── 内部函数 ─────────────────────────────────────────────────────────────────

/**
 * 按文件字节算 sha256，作为产物身份。
 * 不用路径或 mtime：那些每次运行都会变，会让两个不同文件声称自己是同一产物。
 */
async function computeFileHash(filePath: string): Promise<string> {
  const bytes = await readFile(filePath);
  return createHash("sha256").update(bytes).digest("hex");
}

/** 建好交付目录并返回其绝对路径（已存在时直接复用）；`subPath` 是相对交付根目录的分桶子路径。 */
function ensureDeliveryDir(subPath: string): Promise<string> {
  const fullPath = join(DELIVERY_STORAGE_DIR, subPath);
  return mkdir(fullPath, { recursive: true }).then(() => fullPath);
}

/** 按目标格式挑扩展名（带点）；格式缺失或不在白名单时按 `.mp4` 处理。 */
function chooseExtension(format?: string): string {
  if (format && SUPPORTED_VARIANT_FORMATS.has(format)) return `.${format}`;
  return ".mp4";
}

// ── 对外接口 ─────────────────────────────────────────────────────────────────

/**
 * 把产物落到交付库，产出下载/预览可用的本地路径。
 *
 * 幂等：目标文件已存在且非空时直接复用（同一内容 hash 天然指向同一路径），母版与预览因此共用
 * 同一份文件、返回同一 contentHash。只支持本地文件：`remote_url` 目前直接返回
 * `reference_unavailable` / `remote_download_not_implemented`，不下载也不伪造成功。
 * 失败一律 `reference_unavailable` 且 `recoverable: true`（拷贝失败、目标为空）。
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

  const isRemote = artifact.location.kind === "remote_url";
  const sourcePath = artifact.location.value;

  // 目标路径按内容 hash 分桶，避免单目录堆几万个文件。
  const destDir = await ensureDeliveryDir(artifact.contentHash.slice(0, 2));
  const ext = extname(sourcePath) || ".mp4";
  const destPath = join(destDir, `${artifact.contentHash}${ext}`);

  try {
    // 已交付过就直接复用：同 hash 同路径，重复调用不会重写文件。
    const existingStat = await stat(destPath).catch(() => null);
    if (existingStat?.isFile() && existingStat.size > 0) {
      return productionOk({
        localPath: destPath,
        contentHash: artifact.contentHash,
      });
    }

    if (isRemote) {
      // 远端 URL 需要真正下载才能交付；这里没有实现 HTTP 拉取，只报可重试的不可用。
      return productionError("reference_unavailable", "remote_download_not_implemented", {
        recoverable: true,
        details: { url: sourcePath, contentHash: artifact.contentHash },
      });
    }

    await copyFile(sourcePath, destPath);

    // 复核副本非空：空文件当成交付物会让下游拿到「成功但没内容」的结果。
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
 * 按规格派生一个产物变体（改容器、改分辨率、裁剪），尽量不重新生成整片。
 *
 * 做法：格式先归一成小写，规格校验通过后按 `sha256(源 hash + 规格 JSON)` 前 40 位定位缓存路径
 * （`variants/v2/…`，v2 避开旧版编码失败留下的残片）；缓存命中且文件非空就复用，并按文件字节
 * 重算 contentHash。需要转码时用 ffmpeg 写临时文件、成功后再 `rename` 原子发布；源必须是本地
 * 且非空的文件。
 *
 * 失败语义：`language` 一律返回 `reference_unavailable` /
 * `language_variant_requires_subtitle_or_audio_track`（换语言要有字幕或音轨实现，不能静默返回原片）；
 * 转码失败返回 `reference_unavailable` / `variant_derivation_ffmpeg_failed`，均可重试。
 * 规格完全为空时不转码，直接引用同一文件（回读字节 hash），此时命中 `else` 分支。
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

  // 先归一一次，后面的校验、缓存身份、扩展名和编码器选择才能用同一个值。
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

  // 裁剪区间校验：单位 ms，起点非负整数，终点必须晚于起点，长度不超过 15 分钟。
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

  const variantId = `var_${randomUUID().slice(0, 12)}`;

  // 缓存身份：源 hash 加规格 JSON；同一源同一规格永远得到同一路径。
  const hashInput = `${artifact.contentHash}:${JSON.stringify(variantSpec)}`;
  const variantHash = createHash("sha256").update(hashInput).digest("hex").slice(0, 40);

  const ext = chooseExtension(variantSpec.format);
  // 旧缓存条目可能是编码器失败留下的残缺文件，所以 v2 目录与旧版隔离。
  const destDir = join(DELIVERY_STORAGE_DIR, "variants", "v2", variantHash.slice(0, 2));
  await mkdir(destDir, { recursive: true });
  const destPath = join(destDir, `${variantHash}${ext}`);

  // 命中缓存时按文件字节重算 hash：返回规格 hash 会让不同内容拿到同一身份。
  const existingStat = await stat(destPath).catch(() => null);
  if (existingStat?.isFile() && existingStat.size > 0) {
    return productionOk({
      ...artifact,
      artifactId: variantId,
      kind: "variant",
      contentHash: await computeFileHash(destPath),
      location: { kind: "local_path", value: destPath },
      derivedFrom: { artifactId: artifact.artifactId, revision: artifact.planRevision },
    });
  }

  // 转码要读本地源文件；远端产物得先交付落盘。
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

  // 只要动了容器、分辨率或裁剪就得真编码。
  if (variantSpec.format || variantSpec.resolution || variantSpec.trimMs) {
    const stagingPath = join(destDir, `${variantHash}.${randomUUID()}${ext}`);
    try {
      const { runFfmpeg } = await import("./ffmpeg");
      const args: string[] = ["-y"];

      if (variantSpec.trimMs) {
        // `-ss` 放在 `-i` 前快速定位，`-t` 给相对时长；都换算成秒并保留 3 位小数。
        const startSec = (variantSpec.trimMs.start / 1000).toFixed(3);
        const durationSec = ((variantSpec.trimMs.end - variantSpec.trimMs.start) / 1000).toFixed(3);
        args.push("-ss", startSec, "-i", sourcePath, "-t", durationSec);
      } else {
        args.push("-i", sourcePath);
      }

      // 改分辨率：先按比例缩到能装进目标框，再补边到目标尺寸，保持画幅不变形。
      if (variantSpec.resolution) {
        args.push(
          "-vf",
          `scale=${variantSpec.resolution.width}:${variantSpec.resolution.height}:force_original_aspect_ratio=decrease,pad=${variantSpec.resolution.width}:${variantSpec.resolution.height}:(ow-iw)/2:(oh-ih)/2`,
        );
      }

      // 按容器挑编码器；mp4/mov 用 H.264 + AAC，webm 用 VP9 + Opus。
      const format = variantSpec.format || "mp4";
      if (format === "mp4" || format === "mov") {
        args.push("-c:v", "libx264", "-c:a", "aac");
      } else if (format === "webm") {
        args.push("-c:v", "libvpx-vp9", "-c:a", "libopus");
      } else if (format === "gif") {
        // ffmpeg 只接一条视频滤镜链，再给一个 `-vf` 会静默覆盖前一条，
        // 所以缩放并进同一条链里，并去掉音轨。
        args.push(
          "-vf",
          `fps=10,scale=${variantSpec.resolution?.width ?? 480}:${variantSpec.resolution?.height ?? -1}:flags=lanczos`,
          "-an",
        );
      } else if (format === "png" || format === "jpg") {
        args.push("-frames:v", "1", "-an");
      }

      // 把 moov 前置，播放器才能边下边播。
      if (format === "mp4" || format === "mov") args.push("-movflags", "+faststart");
      args.push(stagingPath);

      await runFfmpeg(args);
      const output = await stat(stagingPath);
      if (!output.isFile() || output.size <= 0) throw new Error("derived_file_empty_or_missing");
      await rename(stagingPath, destPath);
    } catch (error) {
      // 要了格式/分辨率/裁剪就是一次实打实的转码；只回元数据会让调用方以为交付成功，
      // 却拿到未改动的母版。
      return productionError("reference_unavailable", "variant_derivation_ffmpeg_failed", {
        recoverable: true,
        details: { sourcePath, destPath, error: String(error) },
      });
    } finally {
      await rm(stagingPath, { force: true }).catch(() => undefined);
    }
  } else {
    // 规格没有任何结构性改动（如空规格）：不转码，直接引用源文件。
    return productionOk({
      ...artifact,
      artifactId: variantId,
      kind: "variant",
      contentHash: artifact.contentHash,
      location: { kind: "local_path", value: sourcePath },
      derivedFrom: { artifactId: artifact.artifactId, revision: artifact.planRevision },
    });
  }

  // rename 之后再核一次成品，防止空文件被当成派生成功。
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
