/**
 * 项目包导出预览：表行数、媒体数 / 体积 / 缺失数与超限标志（D-1110）。
 *
 * 数据通道：`planProjectArchive`（与下载同一份计划）→ JSON。媒体只 stat，不读字节。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { ProjectArchiveError, planProjectArchive } from "@/lib/server/projectArchive/exportArchive";
import { NextResponse } from "next/server";

/**
 * 预览导出。
 *
 * 鉴权与隔离：`requireProject`，他人项目 404 `not_found`。
 * 输入：无 body、无 query。
 * 输出：200 `{ tables, media: { count, bytes, missing }, chunks, limits: { maxBytes, maxEntries }, overLimit }`。
 * 错误：500 `archive_integrity_failed`（包内扫描到凭证痕迹，fail-closed）。
 * 副作用：无。
 */
export async function GET(_req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  try {
    const plan = await planProjectArchive(serverContext().db, projectId);
    return NextResponse.json(plan.preview);
  } catch (error) {
    if (error instanceof ProjectArchiveError) {
      if (error.code === "project_not_found") {
        return NextResponse.json({ error: "not_found" }, { status: 404 });
      }
      return NextResponse.json({ error: "archive_integrity_failed" }, { status: 500 });
    }
    throw error;
  }
}
