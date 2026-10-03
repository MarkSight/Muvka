/**
 * 本地媒体读取：按 `?path=` 把 Data Root 里的文件（参考图上传、本地渲染产物）以字节流回给浏览器，
 * 供 `<img>`/`<video>` 预览。
 *
 * 安全检查三连，缺一不可：realpath 后必须落在允许的媒体根内（顺带挡掉符号链接逃逸）→ 必须能转成
 * Data Root 相对引用 → 权威版本 owner/项目有效持有授权，或旧项目确有媒体引用。
 * 边界：只读文件，不写、不删、不落库；Data Root 的位置只由 `packages/db/src/dataRoot.ts` 决定。
 * 性能/时序：流式读盘，不把整个文件读进内存；支持单段 `Range`，让 `<video>` 能拖动进度而不重下。
 * 响应头：SVG 按活动内容处理（改回 `application/octet-stream`、加 `Content-Disposition: attachment`、
 * `Content-Security-Policy: sandbox` 与 `X-Content-Type-Options: nosniff`）；其余类型按扩展名给 MIME。
 * ETag 由 size + mtime 组成，重复请求走 304，不碰文件。
 */
import { createReadStream, existsSync, realpathSync, statSync } from "node:fs";
import { extname, sep } from "node:path";
import { Readable } from "node:stream";
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { canReadProjectMediaRef, parseSingleByteRangeHeader } from "@/lib/server/mediaPathPolicy";
import { measured, measuredAsync } from "@/lib/server/perf";
import { allowedMediaRoots } from "@/lib/server/storage";
import { materializeForProvider, toDataRef } from "@markartland/db";
import { NextResponse } from "next/server";

/** 扩展名 → MIME，按小写扩展名匹配；未列出的扩展名回退 `application/octet-stream`。 */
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

/**
 * 读一个本地媒体文件，支持单段 `Range`。
 *
 * 鉴权：`requireProject`；文件还必须属于该项目（见文件头的三道检查），跨项目路径返回 403。
 * 输入：查询参数 `path`（宿主路径或 Data Root 相对引用）；缺失返回 400 `missing_path`。
 * 输出：文件字节；200 / 206（带 `Content-Range`）/ 304（ETag 命中）/ 416（`Range` 非法，带
 * `Content-Range: bytes *\/size`）。空文件单独回 200 加 `Content-Length: 0`，不进流。
 * 错误：403 `forbidden`（越界、不是 Data Root 引用、属于别的项目）、404 `not_found`（路径解析失败或
 * 文件不存在）。
 * 副作用：无；只读。`measured*` 只是性能采样，默认不输出（`MARKARTLAND_PERF_LOG=1` 才打印）。
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await measuredAsync("media:require-project", () => requireProject(projectId));
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const raw = new URL(req.url).searchParams.get("path");
  if (!raw) return NextResponse.json({ error: "missing_path" }, { status: 400 });

  // 先解析真实路径再按 Data Root 范围收窄：realpath 同时挡掉符号链接逃逸。
  const { db } = serverContext();
  const roots = measured("media:allowed-roots", () => allowedMediaRoots(db));
  let full: string;
  try {
    full = measured("media:realpath", () => realpathSync(materializeForProvider(raw)));
  } catch {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  if (!roots.some((root) => full === root || full.startsWith(root + sep))) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  let dataRef: string;
  try {
    dataRef = toDataRef(full);
  } catch {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  if (!canReadProjectMediaRef(db, { dataRef, projectId, userId: project.userId })) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  const stat = measured("media:stat", () => (existsSync(full) ? statSync(full) : null));
  if (!stat?.isFile()) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const type = CONTENT_TYPES[extname(full).toLowerCase()] ?? "application/octet-stream";
  // SVG 是活动内容：不能按 image/svg+xml 内联返回，否则预览里的脚本会在同源下执行。
  const activeContent = type === "image/svg+xml";
  const responseType = activeContent ? "application/octet-stream" : type;
  const isolationHeaders: Record<string, string> = activeContent
    ? {
        "Content-Disposition": `attachment; filename="${encodeURIComponent(full.split(sep).at(-1) ?? "media.svg")}"`,
        "Content-Security-Policy": "sandbox; default-src 'none'",
        "X-Content-Type-Options": "nosniff",
      }
    : {};
  const size = stat.size;
  // 便宜的校验器，键是 size + mtime：重新生成会同时改掉两者，所以 ETag 相同就说明字节没变，
  // 可以直接回 304 而不碰文件。这样缓存可以给得比较长，又不会发过期媒体。
  const etag = `"${size}-${Math.round(stat.mtimeMs)}"`;
  const cacheControl = "private, max-age=3600, must-revalidate";

  if (req.headers.get("if-none-match") === etag) {
    return new NextResponse(null, {
      status: 304,
      headers: { ETag: etag, "Cache-Control": cacheControl },
    });
  }

  // 空文件不能走流：区间会变成 end < start，createReadStream 直接报错。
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

  // 直接从磁盘流出去，不把整个文件读进内存：大图和拖进度条的 video 才快，也不会让一个
  // 大资产把事件循环上其它请求堵住。
  const toBody = (start: number, end: number) =>
    Readable.toWeb(createReadStream(full, { start, end })) as ReadableStream<Uint8Array>;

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
