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

import { existsSync, statSync } from "node:fs";
import { sep } from "node:path";
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { serveLocalFile } from "@/lib/server/localFileResponse";
import { visibleVersionScope } from "@/lib/server/mediaCompat";
import { allowedMediaRoots } from "@/lib/server/storage";
import { materializeForProvider, mediaAssetVersions } from "@muvka/db";
import { eq } from "drizzle-orm";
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

type Params = { params: Promise<{ id: string }> };

/**
 * 读取一个媒体版本的字节流或元数据结构。
 *
 * 鉴权与隔离：当前用户；`ownerUserId` 命中本人，或经 {@link visibleVersionScope} 命中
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
  if (!visibleVersionScope(db, userId, { id, ownerUserId: version.ownerUserId }).visible) {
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

  return serveLocalFile(full, stat.size, stat.mtimeMs, req);
}
