/**
 * 兼容预览（D-1118）：浏览器放不了的媒体按需生成一份可播放的副本，原文件始终是交付源。
 *
 * 数据通道：路由 → {@link assessCompatPreview}（缓存命中 / 判定 / 探测）→ 需要时
 * {@link queueCompatPreview} 入队 `media_compat_preview` → {@link runMediaCompatPreview}（转码、
 * 临时名写完再 rename、回收超限缓存）→ 路由按服务端算出的缓存键提供副本。
 * 边界：副本只放 `storage/preview_cache/`，不写任何库行，交付 / 门禁 / 导出不读它；
 * 授权永远基于源路径，客户端不能传缓存键。
 */
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { extname, join } from "node:path";
import {
  type MuvkaDb,
  creationScopes,
  materializeForProvider,
  mediaAssetMemberships,
  projects,
} from "@muvka/db";
import type { TaskCenter, TaskRow } from "@muvka/tasks";
import { and, eq } from "drizzle-orm";
import { type DeliveryMediaFacts, probeDeliveryMedia } from "./deliveryMediaProbe";
import {
  FfmpegAbortedError,
  FfmpegNotFoundError,
  buildCompatPreviewArgs,
  runFfmpeg,
} from "./ffmpeg";
import { storageRoot } from "./storage";
import { creationTaskScopeProjection } from "./taskSubmission";

/** 转码参数或文件命名变化时递增，旧副本的缓存键随之失效。 */
export const COMPAT_PREVIEW_RECIPE_VERSION = 1;
/** 预览缓存总量上限，10 GiB（自评取值）；超过按修改时间删最旧。 */
export const PREVIEW_CACHE_MAX_BYTES = 10 * 1024 ** 3;
/** 回收的目标水位：删到总量不超过上限的 80%，避免每写一个就回收一次。 */
export const PREVIEW_CACHE_EVICT_TARGET_RATIO = 0.8;

export type CompatMediaKind = "image" | "video" | "audio";

/** 浏览器可直接解码的白名单，保守取值；不在其中的一律走兼容预览。 */
const BROWSER_SAFE_IMAGE_TYPES: ReadonlySet<string> = new Set(["png", "jpeg", "webp", "gif"]);
const BROWSER_SAFE_VIDEO_CONTAINERS: ReadonlySet<string> = new Set(["mov", "mp4", "webm"]);
const BROWSER_SAFE_AUDIO_CONTAINERS: ReadonlySet<string> = new Set([
  "mov",
  "mp4",
  "m4a",
  "mp3",
  "wav",
  "ogg",
  "aac",
  "webm",
]);
const BROWSER_SAFE_H264_PIXEL_FORMATS: ReadonlySet<string> = new Set(["yuv420p", "yuvj420p"]);
const BROWSER_SAFE_OPEN_VIDEO_CODECS: ReadonlySet<string> = new Set(["vp8", "vp9", "av1"]);
const BROWSER_SAFE_AUDIO_CODECS: ReadonlySet<string> = new Set([
  "aac",
  "mp3",
  "opus",
  "vorbis",
  "pcm_s16le",
  "pcm_s24le",
  "pcm_u8",
]);

export type CompatVerdict =
  | { compatible: true }
  | {
      compatible: false;
      reason: "container" | "video_codec" | "pixel_format" | "audio_codec" | "image_format";
    };

/**
 * 判定浏览器能否直接播放 / 显示：图片看嗅探出的真实类型（不信扩展名），视频与音频看 ffprobe 事实。
 * 事实缺失（探测不可用）无法判定，按不兼容的 `container` 返回，由调用方先处理 `unavailable`。
 */
export function browserPlaybackCompat(input: {
  kind: CompatMediaKind;
  sniffedType: string | null;
  facts: DeliveryMediaFacts | null;
}): CompatVerdict {
  if (input.kind === "image") {
    return input.sniffedType && BROWSER_SAFE_IMAGE_TYPES.has(input.sniffedType)
      ? { compatible: true }
      : { compatible: false, reason: "image_format" };
  }
  const { facts } = input;
  if (!facts) return { compatible: false, reason: "container" };
  const containers =
    input.kind === "video" ? BROWSER_SAFE_VIDEO_CONTAINERS : BROWSER_SAFE_AUDIO_CONTAINERS;
  if (!facts.container.some((name) => containers.has(name))) {
    return { compatible: false, reason: "container" };
  }
  if (input.kind === "video") {
    const codec = facts.video.codec;
    if (!facts.video.present || !codec) return { compatible: false, reason: "video_codec" };
    const pixelFormat = facts.video.pixelFormat ?? "";
    if (codec === "h264") {
      if (!BROWSER_SAFE_H264_PIXEL_FORMATS.has(pixelFormat)) {
        return { compatible: false, reason: "pixel_format" };
      }
    } else if (BROWSER_SAFE_OPEN_VIDEO_CODECS.has(codec)) {
      if (pixelFormat !== "yuv420p") return { compatible: false, reason: "pixel_format" };
    } else {
      return { compatible: false, reason: "video_codec" };
    }
    if (facts.audio.present && !BROWSER_SAFE_AUDIO_CODECS.has(facts.audio.codec ?? "")) {
      return { compatible: false, reason: "audio_codec" };
    }
    return { compatible: true };
  }
  return facts.audio.present && BROWSER_SAFE_AUDIO_CODECS.has(facts.audio.codec ?? "")
    ? { compatible: true }
    : { compatible: false, reason: "audio_codec" };
}

const KIND_BY_EXTENSION: Record<string, CompatMediaKind> = {
  ".png": "image",
  ".jpg": "image",
  ".jpeg": "image",
  ".webp": "image",
  ".gif": "image",
  ".tif": "image",
  ".tiff": "image",
  ".bmp": "image",
  ".mp4": "video",
  ".m4v": "video",
  ".mov": "video",
  ".webm": "video",
  ".mkv": "video",
  ".avi": "video",
  ".mp3": "audio",
  ".wav": "audio",
  ".m4a": "audio",
  ".aac": "audio",
  ".ogg": "audio",
  ".opus": "audio",
  ".flac": "audio",
};

/** 按扩展名判媒体种类；不认识的返回 null（没有可生成的预览）。 */
export function compatKindOfPath(path: string): CompatMediaKind | null {
  return KIND_BY_EXTENSION[extname(path).toLowerCase()] ?? null;
}

/** 按文件头判图片真实类型；认不出返回 null。SVG 是活动内容，不算浏览器安全类型。 */
export function sniffImageType(path: string): string | null {
  let head = Buffer.alloc(16);
  const fd = openSync(path, "r");
  try {
    const read = readSync(fd, head, 0, 16, 0);
    head = head.subarray(0, read);
  } finally {
    closeSync(fd);
  }
  const ascii = (offset: number, text: string) =>
    head.subarray(offset, offset + text.length).toString("latin1") === text;
  if (head[0] === 0x89 && ascii(1, "PNG")) return "png";
  if (head[0] === 0xff && head[1] === 0xd8) return "jpeg";
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return "webp";
  if (ascii(0, "GIF8")) return "gif";
  if (ascii(0, "II*\0") || ascii(0, "MM\0*")) return "tiff";
  if (ascii(0, "BM")) return "bmp";
  return null;
}

const PREVIEW_EXTENSION: Record<CompatMediaKind, string> = {
  video: "mp4",
  image: "png",
  audio: "m4a",
};

/**
 * 缓存键：源引用、大小、修改时间与转码配方版本；源文件任何变化都得到新键。
 * 用 join 拼空字符分隔：模板字符串里 `\0` 紧邻常量插值时，生产构建压缩器会把常量内联成 `\01` 八进制转义而构建失败。
 */
export function compatPreviewCacheKey(input: {
  dataRef: string;
  size: number;
  mtimeMs: number;
}): string {
  return createHash("sha256")
    .update(
      [input.dataRef, input.size, input.mtimeMs, COMPAT_PREVIEW_RECIPE_VERSION].join("\u0000"),
    )
    .digest("hex");
}

/** 预览目录与某个缓存键的副本宿主路径。 */
export function compatPreviewDirectory(db: MuvkaDb): string {
  return join(storageRoot(db), "preview_cache");
}

export function compatPreviewPath(db: MuvkaDb, cacheKey: string, kind: CompatMediaKind): string {
  return join(compatPreviewDirectory(db), `${cacheKey}.${PREVIEW_EXTENSION[kind]}`);
}

/** 已生成的副本（存在且是普通文件）；否则 null。 */
export function findCompatPreview(
  db: MuvkaDb,
  cacheKey: string,
  kind: CompatMediaKind,
): { path: string; size: number; mtimeMs: number } | null {
  const path = compatPreviewPath(db, cacheKey, kind);
  if (!existsSync(path)) return null;
  const stat = statSync(path);
  return stat.isFile() ? { path, size: stat.size, mtimeMs: stat.mtimeMs } : null;
}

/** 按源文件算出缓存键并找副本；GET 路由只认已存在的副本，不为评估再起探测进程。 */
export function findCompatPreviewForSource(
  db: MuvkaDb,
  source: { full: string; dataRef: string; size: number; mtimeMs: number },
): { path: string; size: number; mtimeMs: number } | null {
  const kind = compatKindOfPath(source.full);
  return kind ? findCompatPreview(db, compatPreviewCacheKey(source), kind) : null;
}

/** 兼容预览评估结果；`needed` 表示需要入队生成。 */
export type CompatAssessment =
  | {
      status: "ready" | "not_needed" | "unavailable";
      cacheKey: string;
      kind: CompatMediaKind | null;
    }
  | { status: "needed"; cacheKey: string; kind: CompatMediaKind };

/**
 * 评估一个已通过授权闸门的源文件：副本已存在 → `ready`；种类不认识或探测不可用 → `unavailable`；
 * 浏览器能直接放 → `not_needed`；否则 `needed`。探测复用 `probeDeliveryMedia`（带缓存）。
 */
export async function assessCompatPreview(
  db: MuvkaDb,
  source: { full: string; dataRef: string; size: number; mtimeMs: number },
  deps: { probe?: typeof probeDeliveryMedia } = {},
): Promise<CompatAssessment> {
  const cacheKey = compatPreviewCacheKey(source);
  const kind = compatKindOfPath(source.full);
  if (!kind) return { status: "unavailable", cacheKey, kind: null };
  if (findCompatPreview(db, cacheKey, kind)) return { status: "ready", cacheKey, kind };
  let facts: DeliveryMediaFacts | null = null;
  let sniffedType: string | null = null;
  if (kind === "image") {
    try {
      sniffedType = sniffImageType(source.full);
    } catch {
      return { status: "unavailable", cacheKey, kind };
    }
    // 认不出的图片（含 SVG）没有可靠的转码输入，不承诺预览
    if (!sniffedType) return { status: "unavailable", cacheKey, kind };
  } else {
    const probe = await (deps.probe ?? probeDeliveryMedia)({ mediaPath: source.full });
    if (probe.status !== "available") return { status: "unavailable", cacheKey, kind };
    facts = probe.facts;
  }
  const verdict = browserPlaybackCompat({ kind, sniffedType, facts });
  return verdict.compatible
    ? { status: "not_needed", cacheKey, kind }
    : { status: "needed", cacheKey, kind };
}

/** 兼容预览任务的归属：项目来源是项目；媒体版本来源按私有域口径 `projectId = ""` + `scopeId`（D-022）。 */
type CompatScope = { id: string; kind: string; projectId: string | null };

export type CompatTaskOwner = { projectId: string } | { scope: CompatScope | null };

/**
 * 入队一条兼容预览任务；同一缓存键的活动任务由 `createOrReuseActive` 按载荷去重，
 * 调度按 `media-preview:<cacheKey>` 串行，同一份预览不会并发生成两次。
 */
export function queueCompatPreview(
  taskCenter: Pick<TaskCenter, "createOrReuseActive">,
  owner: CompatTaskOwner,
  input: { cacheKey: string; kind: CompatMediaKind; sourceRef: string },
): { taskId: string; reused: boolean } {
  const projection =
    "projectId" in owner
      ? { projectId: owner.projectId }
      : owner.scope
        ? creationTaskScopeProjection(owner.scope)
        : { projectId: "" };
  const result = taskCenter.createOrReuseActive({
    ...projection,
    type: "media_compat_preview",
    relatedObject: null,
    model: null,
    description: "Prepare compatible preview",
    payload: { cacheKey: input.cacheKey, kind: input.kind, sourceRef: input.sourceRef },
    // 转码失败是确定性的（坏文件、缺工具），重试没有意义
    maxRetries: 0,
  });
  return { taskId: result.task.id, reused: result.reused };
}

/**
 * 当前用户看见某个媒体版本的结果：`visible: false` 是既非 owner 也无有效 membership（调用方按不存在处理）；
 * 可见时 `scope` 是任务应归属的创建域（有效 membership 的私有域 / 项目域，其次是 owner 自己的私有域）。
 * owner 还没有任何创建域行时 `scope` 为 null，任务仍按 `projectId = ""` 入队，只是没有域投影。
 */
export function visibleVersionScope(
  db: MuvkaDb,
  userId: string,
  version: { id: string; ownerUserId: string },
): { visible: false } | { visible: true; scope: CompatScope | null } {
  const memberships = db
    .select({
      id: creationScopes.id,
      kind: creationScopes.kind,
      projectId: creationScopes.projectId,
      ownerUserId: creationScopes.ownerUserId,
    })
    .from(mediaAssetMemberships)
    .innerJoin(creationScopes, eq(creationScopes.id, mediaAssetMemberships.scopeId))
    .where(
      and(
        eq(mediaAssetMemberships.mediaVersionId, version.id),
        eq(mediaAssetMemberships.state, "active"),
      ),
    )
    .all();
  for (const scope of memberships) {
    if (scope.kind === "private") {
      if (scope.ownerUserId === userId) return { visible: true, scope };
      continue;
    }
    if (!scope.projectId) continue;
    const project = db
      .select({ userId: projects.userId, deletedAt: projects.deletedAt })
      .from(projects)
      .where(eq(projects.id, scope.projectId))
      .get();
    if (project && project.deletedAt === 0 && project.userId === userId) {
      return { visible: true, scope };
    }
  }
  if (version.ownerUserId !== userId) return { visible: false };
  const own = db
    .select({
      id: creationScopes.id,
      kind: creationScopes.kind,
      projectId: creationScopes.projectId,
    })
    .from(creationScopes)
    .where(and(eq(creationScopes.kind, "private"), eq(creationScopes.ownerUserId, userId)))
    .get();
  return { visible: true, scope: own ?? null };
}

/** 预览生成失败：`code` 稳定，`retry: false`——坏文件与缺工具重试不会好。 */
export class CompatPreviewError extends Error {
  readonly retry = { retry: false as const };

  constructor(readonly code: "preview_unavailable" | "preview_failed") {
    super(code);
    this.name = "CompatPreviewError";
  }
}

/**
 * 回收预览缓存：总量超过 `maxBytes` 就按修改时间删最旧，直到不超过上限的 80%。
 * `keep` 是刚写好的副本，永远不删；残留的 `.part` 临时文件一并计入并优先回收。
 */
export function evictPreviewCache(
  directory: string,
  options: { maxBytes?: number; keep?: string } = {},
): string[] {
  const maxBytes = options.maxBytes ?? PREVIEW_CACHE_MAX_BYTES;
  if (!existsSync(directory)) return [];
  const entries = readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    const stat = statSync(path);
    return stat.isFile() ? [{ path, size: stat.size, mtimeMs: stat.mtimeMs }] : [];
  });
  let total = entries.reduce((sum, entry) => sum + entry.size, 0);
  if (total <= maxBytes) return [];
  const target = maxBytes * PREVIEW_CACHE_EVICT_TARGET_RATIO;
  const removed: string[] = [];
  for (const entry of entries.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
    if (total <= target) break;
    if (entry.path === options.keep) continue;
    rmSync(entry.path, { force: true });
    removed.push(entry.path);
    total -= entry.size;
  }
  return removed;
}

/** worker 注入点：ffmpeg 与缓存上限。 */
export interface CompatPreviewDeps {
  runFfmpeg?: (args: string[], options: { signal?: AbortSignal }) => Promise<unknown>;
  maxBytes?: number;
}

/**
 * 兼容预览任务（D-1118）。`payload = { cacheKey, kind, sourceRef }`，任务无关联对象。
 *
 * 副本写入 `storage/preview_cache/<cacheKey>.<ext>`：先写 `.part` 临时名，成功后 rename，读者看不到半个文件；
 * 副本已存在直接成功（续跑 / 重复入队）。写完回收超限缓存，回收永远不删刚写的副本。
 * 失败分类（都 `retry: false`）：媒体处理封装缺失 → `preview_unavailable`；解码 / 转码失败 → `preview_failed`。
 * 取消：删临时文件后重新抛出，任务中心按取消处理。
 */
export async function runMediaCompatPreview(
  db: MuvkaDb,
  task: TaskRow,
  signal?: AbortSignal,
  deps: CompatPreviewDeps = {},
): Promise<void> {
  const { cacheKey, kind, sourceRef } = task.payload as {
    cacheKey?: unknown;
    kind?: unknown;
    sourceRef?: unknown;
  };
  if (
    typeof cacheKey !== "string" ||
    !/^[0-9a-f]{64}$/.test(cacheKey) ||
    (kind !== "image" && kind !== "video" && kind !== "audio") ||
    typeof sourceRef !== "string"
  ) {
    throw new CompatPreviewError("preview_failed");
  }
  const output = compatPreviewPath(db, cacheKey, kind);
  if (existsSync(output)) return;
  const source = materializeForProvider(sourceRef);
  if (!existsSync(source)) throw new CompatPreviewError("preview_failed");

  mkdirSync(compatPreviewDirectory(db), { recursive: true, mode: 0o700 });
  const partial = `${output}.part`;
  try {
    await (deps.runFfmpeg ?? ((args, options) => runFfmpeg(args, options)))(
      buildCompatPreviewArgs({ kind, input: source, output: partial }),
      { signal },
    );
    if (signal?.aborted) throw new FfmpegAbortedError();
    renameSync(partial, output);
  } catch (error) {
    rmSync(partial, { force: true });
    if (error instanceof FfmpegAbortedError || signal?.aborted) throw error;
    if (error instanceof FfmpegNotFoundError) throw new CompatPreviewError("preview_unavailable");
    throw new CompatPreviewError("preview_failed");
  }
  evictPreviewCache(compatPreviewDirectory(db), {
    maxBytes: deps.maxBytes ?? PREVIEW_CACHE_MAX_BYTES,
    keep: output,
  });
}
