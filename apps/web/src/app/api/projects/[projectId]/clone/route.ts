/**
 * 复制项目：建一个导入中的项目壳，入队 `project_archive_import`（克隆来源），由 worker 共享字节还原。
 *
 * 数据通道：项目卡菜单「复制项目」→ 本路由 → `createImportShellProject` + `enqueueProjectArchiveImport`。
 * 隔离：源项目走 `requireProject`，他人 / 不存在 / 回收站里的项目一律 404；仍在导入中或导入失败的源项目 409
 * （没有完整数据可复制）。
 * 边界：服务端没有请求语言解析，新项目默认名称是「<源名> copy」；三语默认名由前端组好后以 `name` 传入。
 */
import { serverContext } from "@/lib/server/context";
import {
  createImportShellProject,
  markProjectImportState,
} from "@/lib/server/dataObjects/projectCommands";
import { requireProject } from "@/lib/server/guard";
import { enqueueProjectArchiveImport } from "@/lib/server/projectArchive/importTasks";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { newId } from "@muvka/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

/** 请求体：`name` 可选，去空白后 1～200 字符。 */
const Body = z.object({ name: z.string().trim().min(1).max(200).optional() });

/**
 * 输出：202 `{ projectId, taskId }`。
 * 错误：404 `not_found`；409 `project_not_ready`；400 `invalid_input`；500 `import_enqueue_failed`（项目壳已标 failed）。
 */
export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const source = await requireProject(projectId);
  if (!source) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (source.importState !== "ready") {
    return NextResponse.json({ error: "project_not_ready" }, { status: 409 });
  }
  const parsed = Body.safeParse((await readJsonBodyOrNull(req)) ?? {});
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const { db, taskCenter } = serverContext();
  const shell = createImportShellProject(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    { name: parsed.data.name ?? `${source.name} copy`, ownerUserId: source.userId },
  );
  try {
    const task = enqueueProjectArchiveImport(taskCenter, {
      projectId: shell.id,
      ownerUserId: source.userId,
      source: { kind: "clone", sourceProjectId: projectId },
    });
    return NextResponse.json({ projectId: shell.id, taskId: task.id }, { status: 202 });
  } catch {
    markProjectImportState(db, shell.id, "failed");
    return NextResponse.json({ error: "import_enqueue_failed" }, { status: 500 });
  }
}
