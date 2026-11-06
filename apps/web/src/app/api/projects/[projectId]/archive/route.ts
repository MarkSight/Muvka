/**
 * 项目包下载：把一个项目打成 `.muvka.zip` 流式返回（D-1110）。
 *
 * 数据通道：`planProjectArchive`（读库规划条目）→ `createZipStream`（清单第一条，随后切片库、媒体、归档块）→
 * 响应体。不写库、不落临时文件；用 GET 让浏览器把响应直接流到磁盘。
 * 与 `archive/preview` 共用同一份计划，预览看到的超限判定就是这里的 409 判定。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { ProjectArchiveError, planProjectArchive } from "@/lib/server/projectArchive/exportArchive";
import { createZipStream } from "@/lib/server/zipArchive";
import { NextResponse } from "next/server";

/**
 * 下载项目包。
 *
 * 鉴权与隔离：`requireProject`，他人项目 404 `not_found`。
 * 输入：无 body、无 query。
 * 输出：200 的 ZIP 流，`Content-Disposition` 文件名 `<项目名>-<yyyyMMdd>.muvka.zip`；
 * `X-Archive-Entry-Count` 是条目数，`X-Archive-Missing` 是导出时已不存在的媒体 / 归档块引用数。
 * 错误：409 `archive_too_large`（带 `{bytes, entries}`，超过 8 GiB 或 20000 条目）；
 * 500 `archive_integrity_failed`（包内扫描到凭证痕迹，fail-closed，不透出细节）。
 * 副作用：无。媒体在流式期间被删除时响应中断。
 */
export async function GET(_req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  let plan: Awaited<ReturnType<typeof planProjectArchive>>;
  try {
    plan = await planProjectArchive(serverContext().db, projectId);
  } catch (error) {
    if (error instanceof ProjectArchiveError) {
      if (error.code === "project_not_found") {
        return NextResponse.json({ error: "not_found" }, { status: 404 });
      }
      return NextResponse.json({ error: "archive_integrity_failed" }, { status: 500 });
    }
    throw error;
  }
  if (plan.preview.overLimit) {
    return NextResponse.json(
      { error: "archive_too_large", bytes: plan.totalBytes, entries: plan.entries.length },
      { status: 409 },
    );
  }
  return new NextResponse(createZipStream(plan.entries), {
    status: 200,
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${plan.fileName}"; filename*=UTF-8''${encodeURIComponent(plan.fileName)}`,
      "Cache-Control": "no-store",
      "X-Archive-Entry-Count": String(plan.entries.length),
      "X-Archive-Missing": String(plan.manifest.missingMedia.length),
    },
  });
}
