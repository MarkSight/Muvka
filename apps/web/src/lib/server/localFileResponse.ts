/**
 * 本地媒体文件的受控读取：项目媒体路由、媒体版本路由与兼容预览三处共用的闸门与 HTTP 响应。
 *
 * 数据通道：路由 → {@link resolveLocalMedia}（realpath、允许根、项目授权）→ {@link serveLocalFile}
 * （ETag / 304、单段 Range / 206、空文件、SVG 活动内容隔离）。
 * 边界：只读文件，不写、不删、不落库。授权永远基于源路径，调用方不得把客户端传来的缓存键当授权依据。
 */
import { createReadStream, existsSync, realpathSync, statSync } from "node:fs";
import { extname, sep } from "node:path";
import { Readable } from "node:stream";
import { type MuvkaDb, materializeForProvider, toDataRef } from "@muvka/db";
import { NextResponse } from "next/server";
import { canReadProjectMediaRef, parseSingleByteRangeHeader } from "./mediaPathPolicy";
import { allowedMediaRoots } from "./storage";

/** 扩展名（小写）→ MIME；未列出的扩展名回退 `application/octet-stream`。 */
const CONTENT_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
};

/** 按扩展名给 MIME，未知回退 `application/octet-stream`。 */
export function localFileContentType(fullPath: string): string {
  return CONTENT_TYPES[extname(fullPath).toLowerCase()] ?? "application/octet-stream";
}

/** 项目媒体闸门的结果：通过时带宿主路径、Data Root 相对引用与文件事实。 */
export type LocalMediaResolution =
  | { ok: true; full: string; dataRef: string; size: number; mtimeMs: number }
  | { ok: false; status: 403 | 404; error: "forbidden" | "not_found" };

/**
 * 项目媒体闸门，三道检查缺一不可：realpath 后必须落在允许的媒体根内（顺带挡掉符号链接逃逸）→
 * 必须能转成 Data Root 相对引用 → 项目有效持有该引用的授权（见 `canReadProjectMediaRef`）。
 * 路径解析失败与文件不存在是 404，越界、非 Data Root 引用、不属于本项目是 403；
 * 想把全部失败统一成 404 的调用方（兼容预览）自行映射。
 */
export function resolveLocalMedia(
  db: MuvkaDb,
  input: { raw: string; projectId: string; userId: string },
): LocalMediaResolution {
  let full: string;
  try {
    full = realpathSync(materializeForProvider(input.raw));
  } catch {
    return { ok: false, status: 404, error: "not_found" };
  }
  const roots = allowedMediaRoots(db);
  if (!roots.some((root) => full === root || full.startsWith(root + sep))) {
    return { ok: false, status: 403, error: "forbidden" };
  }
  let dataRef: string;
  try {
    dataRef = toDataRef(full);
  } catch {
    return { ok: false, status: 403, error: "forbidden" };
  }
  if (!canReadProjectMediaRef(db, { dataRef, projectId: input.projectId, userId: input.userId })) {
    return { ok: false, status: 403, error: "forbidden" };
  }
  const stat = existsSync(full) ? statSync(full) : null;
  if (!stat?.isFile()) return { ok: false, status: 404, error: "not_found" };
  return { ok: true, full, dataRef, size: stat.size, mtimeMs: stat.mtimeMs };
}

/**
 * 流式返回一个本地文件，支持单段 `Range`。
 *
 * 响应：200 / 206（带 `Content-Range`）/ 304（`If-None-Match` 命中 ETag，不碰文件）/ 416（Range 非法）；
 * 空文件单独回 200 加 `Content-Length: 0`，不进流（空区间会让 `createReadStream` 报错）。
 * ETag 由 size + mtime 组成：重新生成会同时改掉两者，相同即字节未变。缓存只给 1 小时并要求回源校验，
 * 因为授权结果可能随项目或 membership 变化。
 * SVG 是活动内容：改回 `application/octet-stream`，加附件下载、`sandbox` CSP 与 `nosniff`，防止预览里的脚本同源执行。
 * `contentType` 缺省时按扩展名推断。
 */
export function serveLocalFile(
  fullPath: string,
  size: number,
  mtimeMs: number,
  req: Request,
  contentType?: string,
): NextResponse {
  const type = contentType ?? localFileContentType(fullPath);
  const activeContent = type === "image/svg+xml";
  const responseType = activeContent ? "application/octet-stream" : type;
  const isolationHeaders: Record<string, string> = activeContent
    ? {
        "Content-Disposition": `attachment; filename="${encodeURIComponent(fullPath.split(sep).at(-1) ?? "media.svg")}"`,
        "Content-Security-Policy": "sandbox; default-src 'none'",
        "X-Content-Type-Options": "nosniff",
      }
    : {};
  const etag = `"${size}-${Math.round(mtimeMs)}"`;
  const cacheControl = "private, max-age=3600, must-revalidate";

  if (req.headers.get("if-none-match") === etag) {
    return new NextResponse(null, {
      status: 304,
      headers: { ETag: etag, "Cache-Control": cacheControl },
    });
  }
  if (size === 0) {
    return new NextResponse(null, {
      status: 200,
      headers: {
        "Content-Type": responseType,
        "Content-Length": "0",
        ETag: etag,
        ...isolationHeaders,
      },
    });
  }

  // 直接从磁盘流出去，不把整个文件读进内存：大文件和拖进度条的 video 才快
  const toBody = (start: number, end: number) =>
    Readable.toWeb(createReadStream(fullPath, { start, end })) as ReadableStream<Uint8Array>;

  const range = parseSingleByteRangeHeader(req.headers.get("range"), size);
  if (range === "invalid") {
    return new NextResponse(null, {
      status: 416,
      headers: { "Content-Range": `bytes */${size}` },
    });
  }
  if (range) {
    const { start, end } = range;
    return new NextResponse(toBody(start, end), {
      status: 206,
      headers: {
        "Content-Type": responseType,
        "Content-Length": String(end - start + 1),
        "Content-Range": `bytes ${start}-${end}/${size}`,
        "Accept-Ranges": "bytes",
        "Cache-Control": cacheControl,
        ETag: etag,
        ...isolationHeaders,
      },
    });
  }
  return new NextResponse(toBody(0, size - 1), {
    status: 200,
    headers: {
      "Content-Type": responseType,
      "Content-Length": String(size),
      "Accept-Ranges": "bytes",
      "Cache-Control": cacheControl,
      ETag: etag,
      ...isolationHeaders,
    },
  });
}
