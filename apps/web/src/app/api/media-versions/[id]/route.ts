/**
 * 按版本 id 提供受权访问的媒体文件：创建候选的图片、视频、音频预览与下载都走这里，前端不拼物理路径。
 *
 * 数据通道：`MediaPreview`/候选卡片 → 本路由 → `mediaAssetVersions.dataRef` → Data Root 下的文件流。
 * 边界：只读；不做转码也不做 Range 之外的分段。路径解析归 `materializeForProvider`，
 * 允许根判定归 `allowedMediaRoots`，本路由只做可见性校验与 304/206 的 HTTP 语义。
 * SVG 按活动内容处理（回 `application/octet-stream` + `Content-Disposition: attachment` +
 * `Content-Security-Policy: sandbox` 与 `X-Content-Type-Options: nosniff`，与 projects/[projectId]/media
 * 同一口径）；其余类型按扩展名给 MIME。
 * 不变量：
 *   1. 可见性 = 自己是 owner，或在某个有效作用域里有 active membership；不可见与不存在统一 404；
 *   2. 解析出的宿主路径必须落在允许的媒体根之内，否则 403——防的是 dataRef 指向根外文件；
 *   3. 媒体版本不可变，ETag 由 size + mtime 生成，命中即可 304，不读文件内容。
 * 性能/时序：直接流式读盘，不整文件缓冲；支持 Range，`<video>` 才能拖动进度条。
 */

import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, sep } from "node:path";
import { Readable } from "node:stream";
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { allowedMediaRoots } from "@/lib/server/storage";
import {
  type MarkArtLandDb,
  creationScopes,
  materializeForProvider,
  mediaAssetMemberships,
  mediaAssetVersions,
} from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * 按版本 id 提供受权访问的媒体文件：创建候选的图片、视频、音频预览与下载都走这里，前端不拼物理路径。
 *
 * 数据通道：`MediaPreview`/候选卡片 → 本路由 → `mediaAssetVersions.dataRef` → Data Root 下的文件流。
 * 边界：只读；不做转码也不做 Range 之外的分段。路径解析归 `materializeForProvider`，
 * 允许根判定归 `allowedMediaRoots`，本路由只做可见性校验与 304/206 的 HTTP 语义。
 * SVG 按活动内容处理（回 `application/octet-stream` + `Content-Disposition: attachment` +
 * `Content-Security-Policy: sandbox` 与 `X-Content-Type-Options: nosniff`，与 projects/[projectId]/media
 * 同一口径）；其余类型按扩展名给 MIME。
 * 不变量：
 *   1. 可见性 = 自己是 owner，或在某个有效作用域里有 active membership；不可见与不存在统一 404；
 *   2. 解析出的宿主路径必须落在允许的媒体根之内，否则 403——防的是 dataRef 指向根外文件；
 *   3. 媒体版本不可变，ETag 由 size + mtime 生成，命中即可 304，不读文件内容。
 * 性能/时序：直接流式读盘，不整文件缓冲；支持 Range，`<video>` 才能拖动进度条。
 */

/** 扩展名（小写）→ Content-Type；未列出的扩展名回退 `application/octet-stream`。 */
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

type Params = { params: Promise<{ id: string }> };

/**
 * 读取一个媒体版本的字节流或元数据结构。
 *
 * 鉴权与隔离：当前用户；`ownerUserId` 命中本人，或经 {@link isVersionVisibleViaMembership} 命中
 * active membership，两者都不成立返回 404 `not_found`（不泄露版本是否存在）。
 * 输入：路径参数 `id`；可选 `Range` 请求头（只支持单段）。
 * 成功返回：整文件 200 或单段 206，带 `Content-Type`、`Content-Length`、`ETag`、`Accept-Ranges`；
 * `If-None-Match` 命中 ETag 返回 304；零字节文件返回 200 空 body。
 * 错误：未登录 401 `unauthorized`；版本不存在/不可见、dataRef 解析失败、文件不在磁盘 404；
 * 解析出的路径落在允许媒体根之外 403 `forbidden`；Range 非法 416。
 * 副作用：无，只读；不做 Range 之外的分段，也不整文件缓冲。
 */
export async function GET(req: Request, ctx: Params) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { id } = await ctx.params;

  const { db } = serverContext();

  // 查版本行——必须存在且对当前用户可见。
  const version = db
    .select({
      dataRef: mediaAssetVersions.dataRef,
      ownerUserId: mediaAssetVersions.ownerUserId,
      mediaKind: mediaAssetVersions.mediaKind,
      byteLength: mediaAssetVersions.byteLength,
    })
    .from(mediaAssetVersions)
    .where(eq(mediaAssetVersions.id, id))
    .get();
  if (!version) return NextResponse.json({ error: "not_found" }, { status: 404 });

  // 授权：owner 命中，或调用者在某个有效作用域里有 active membership。
  if (version.ownerUserId !== userId && !isVersionVisibleViaMembership(db, userId, id)) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  // 把存储引用解析成宿主文件路径；非法引用（Data Root 之外的绝对路径）抛错，同样按不存在处理。
  let full: string;
  try {
    full = materializeForProvider(version.dataRef);
  } catch {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  // 安全：解析后的宿主路径必须落在允许的媒体根里（根目录取 realpath 后的值），
  // 挡住 dataRef 指向根外文件的引用。
  const roots = allowedMediaRoots(db);
  if (!roots.some((root) => full === root || full.startsWith(root + sep))) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  // 确认文件真的在磁盘上、且是普通文件（目录/设备文件按不存在处理）。
  const stat = existsSync(full) ? statSync(full) : null;
  if (!stat?.isFile()) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const ext = extname(full).toLowerCase();
  const contentType = CONTENT_TYPES[ext] ?? "application/octet-stream";
  // SVG 是活动内容：不能按 image/svg+xml 内联返回，否则预览里的脚本会在同源下执行。
  // 与 projects/[projectId]/media 路由同一口径：按附件下载并加 sandbox/nosniff 隔离头。
  const activeContent = contentType === "image/svg+xml";
  const responseType = activeContent ? "application/octet-stream" : contentType;
  const isolationHeaders: Record<string, string> = activeContent
    ? {
        "Content-Disposition": `attachment; filename="${encodeURIComponent(full.split(sep).at(-1) ?? "media.svg")}"`,
        "Content-Security-Policy": "sandbox; default-src 'none'",
        "X-Content-Type-Options": "nosniff",
      }
    : {};
  const size = stat.size;

  // ETag 用 size + mtime：重新生成会同时改动两者，命中即字节未变，可以不读文件直接 304。
  const etag = `"${size}-${Math.round(stat.mtimeMs)}"`;
  // 内容是私有媒体，允许浏览器缓存 1 小时但每次回源校验；授权结果可能随 membership 变化，不能 immutable。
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

  // 流式返回文件内容——分块读取，`<video>` 拖动进度条依赖 Range。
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

// ── 共用助手 ──────────────────────────────────────────────────────────────────

/**
 * 调用者是否通过 active membership 看见这个版本。
 *
 * 与 copy-to-project 路由里的同名校验同一口径：私人作用域比 `ownerUserId`，项目作用域要项目未删
 * 且属于调用者。差别是这里把 `projects` 查询预编译成 prepared statement，循环里可以复用。
 * 只读；返回 false 表示不可见，不区分「不存在」。
 */
function isVersionVisibleViaMembership(
  db: MarkArtLandDb,
  userId: string,
  mediaVersionId: string,
): boolean {
  const memberships = db
    .select({
      kind: creationScopes.kind,
      projectId: creationScopes.projectId,
      ownerUserId: creationScopes.ownerUserId,
    })
    .from(mediaAssetMemberships)
    .innerJoin(creationScopes, eq(creationScopes.id, mediaAssetMemberships.scopeId))
    .where(
      and(
        eq(mediaAssetMemberships.mediaVersionId, mediaVersionId),
        eq(mediaAssetMemberships.state, "active"),
      ),
    )
    .all();
  if (memberships.length === 0) return false;

  const projectOwnerStmt = db.$client.prepare(
    "SELECT user_id, deleted_at FROM projects WHERE id = ?",
  );

  return memberships.some((membership) => {
    if (membership.kind === "private") return membership.ownerUserId === userId;
    if (!membership.projectId) return false;
    const project = projectOwnerStmt.get(membership.projectId) as
      | { user_id: string; deleted_at: number }
      | undefined;
    return project !== undefined && project.deleted_at === 0 && project.user_id === userId;
  });
}

/** 单段字节区间，两端都含；`end` 已夹到 `size - 1`。 */
type ByteRange = { start: number; end: number };

/**
 * 解析单段 `Range: bytes=…` 请求头，只认 `<start>-<end>`、`<start>-`、`-<suffix>` 三种形态。
 *
 * 返回 `null` 表示没有 Range 头（按整文件 200 处理）；返回 `"invalid"` 表示语法错、越界或反向区间，
 * 调用方回 416；正常返回闭区间。多段 Range 不支持——`<video>` 只发单段。
 * 与 `@/lib/server/mediaPathPolicy` 的同名函数逐字相同，改动时两边要一起改。
 */
function parseSingleByteRangeHeader(
  value: string | null,
  size: number,
): ByteRange | "invalid" | null {
  if (value === null) return null;
  if (!Number.isSafeInteger(size) || size <= 0) return "invalid";
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match || (!match[1] && !match[2])) return "invalid";

  const first = match[1] ? Number(match[1]) : null;
  const last = match[2] ? Number(match[2]) : null;
  if (
    (first !== null && !Number.isSafeInteger(first)) ||
    (last !== null && !Number.isSafeInteger(last))
  ) {
    return "invalid";
  }

  if (first === null) {
    if (last === null || last <= 0) return "invalid";
    return { start: Math.max(size - last, 0), end: size - 1 };
  }
  if (first >= size) return "invalid";
  const end = last === null ? size - 1 : Math.min(last, size - 1);
  return first <= end ? { start: first, end } : "invalid";
}
