/**
 * 项目媒体的兼容预览（D-1118）：`POST` 评估并按需入队，`GET` 提供已生成的副本。
 *
 * 数据通道：`path` → `resolveLocalMedia`（与 `media` 路由同一道授权闸门）→ `assessCompatPreview`
 * → 需要时入队 `media_compat_preview`；副本按服务端由源路径算出的缓存键读取，客户端不能传键。
 * 隔离：`requireProject`；闸门任何失败（越界、非本项目、不存在）都按 404 返回，不泄露文件是否存在。
 * 被 `taskCreationPolicy.test.ts` 按源码扫描：任务创建必须过 `assertTaskEntrypoint` 与 `createOrReuseActive`。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { resolveLocalMedia, serveLocalFile } from "@/lib/server/localFileResponse";
import {
  assessCompatPreview,
  findCompatPreviewForSource,
  queueCompatPreview,
} from "@/lib/server/mediaCompat";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { assertTaskEntrypoint } from "@/lib/server/taskCreationPolicy";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({ path: z.string().min(1).max(4096) }).strict();

/**
 * 评估一个源文件是否需要兼容预览。
 * 输入：JSON `{ path }`。成功 200：`{ status: "ready" | "not_needed" | "unavailable" }`；
 * 需要且未生成 202：`{ status: "queued", taskId }`。错误：400 `invalid_input`；404 `not_found`。
 */
export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  const { db, taskCenter } = serverContext();
  const resolved = resolveLocalMedia(db, {
    raw: parsed.data.path,
    projectId,
    userId: project.userId,
  });
  if (!resolved.ok) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const assessment = await assessCompatPreview(db, resolved);
  if (assessment.status !== "needed") {
    return NextResponse.json({ status: assessment.status });
  }
  assertTaskEntrypoint("media_compat_preview", "page_route");
  const queued = queueCompatPreview(
    taskCenter,
    { projectId },
    { cacheKey: assessment.cacheKey, kind: assessment.kind, sourceRef: resolved.dataRef },
  );
  return NextResponse.json({ status: "queued", taskId: queued.taskId }, { status: 202 });
}

/**
 * 读取已生成的兼容预览副本，支持单段 `Range` 与 ETag。
 * 输入：query `path`（源路径）。错误：400 `missing_path`；404 `not_found`（闸门不过）；
 * 404 `preview_not_ready`（副本还没生成，客户端先 POST）。
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const raw = new URL(req.url).searchParams.get("path");
  if (!raw) return NextResponse.json({ error: "missing_path" }, { status: 400 });

  const { db } = serverContext();
  const resolved = resolveLocalMedia(db, { raw, projectId, userId: project.userId });
  if (!resolved.ok) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const preview = findCompatPreviewForSource(db, resolved);
  if (!preview) return NextResponse.json({ error: "preview_not_ready" }, { status: 404 });
  return serveLocalFile(preview.path, preview.size, preview.mtimeMs, req);
}
