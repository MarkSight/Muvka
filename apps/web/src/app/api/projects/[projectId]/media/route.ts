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
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { resolveLocalMedia, serveLocalFile } from "@/lib/server/localFileResponse";
import { measured, measuredAsync } from "@/lib/server/perf";
import { NextResponse } from "next/server";

/**
 * 读一个本地媒体文件，支持单段 `Range`。
 *
 * 鉴权：`requireProject`；文件还必须属于该项目（见文件头的三道检查），跨项目路径返回 403。
 * 输入：查询参数 `path`（宿主路径或 Data Root 相对引用）；缺失返回 400 `missing_path`。
 * 输出：文件字节；200 / 206（带 `Content-Range`）/ 304（ETag 命中）/ 416（`Range` 非法，带
 * `Content-Range: bytes *\/size`）。空文件单独回 200 加 `Content-Length: 0`，不进流。
 * 错误：403 `forbidden`（越界、不是 Data Root 引用、属于别的项目）、404 `not_found`（路径解析失败或
 * 文件不存在）。
 * 副作用：无；只读。闸门与响应细节在 `localFileResponse`，`measured*` 只是性能采样（`MUVKA_PERF_LOG=1` 才打印）。
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await measuredAsync("media:require-project", () => requireProject(projectId));
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const raw = new URL(req.url).searchParams.get("path");
  if (!raw) return NextResponse.json({ error: "missing_path" }, { status: 400 });

  const { db } = serverContext();
  const resolved = measured("media:resolve", () =>
    resolveLocalMedia(db, { raw, projectId, userId: project.userId }),
  );
  if (!resolved.ok) {
    return NextResponse.json({ error: resolved.error }, { status: resolved.status });
  }
  return serveLocalFile(resolved.full, resolved.size, resolved.mtimeMs, req);
}
