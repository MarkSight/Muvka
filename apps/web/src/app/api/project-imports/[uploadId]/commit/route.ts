/**
 * 提交导入：确认上传完整后建导入项目壳、把暂存包改名到项目目录并入队 `project_archive_import`。
 *
 * 数据通道：分块上传全部到齐 → 本路由 → `assertUploadComplete` 闸门 → `createImportShellProject`
 * → `finalizeUpload`（暂存改名为 `imports/<projectId>/archive.zip`）→ `enqueueProjectArchiveImport`。
 * 隔离：块没到齐或大小不符 409 `upload_incomplete`，别人的上传 404；闸门不通过时不建项目壳、不动暂存文件。
 * 边界：项目壳名称先取上传文件名（去掉 `.muvka.zip` / `.zip`），导入完成后随包里的项目名还原；
 * 改名或入队失败时项目壳标 failed，由任务页 / 删除流程收尾。
 */
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import {
  createImportShellProject,
  markProjectImportState,
  updateProject,
} from "@/lib/server/dataObjects/projectCommands";
import { enqueueProjectArchiveImport } from "@/lib/server/projectArchive/importTasks";
import {
  UPLOAD_FAILURE_STATUS,
  assertUploadComplete,
  finalizeUpload,
} from "@/lib/server/projectArchive/uploads";
import { toDataRef } from "@muvka/db";
import { newId } from "@muvka/shared";
import { NextResponse } from "next/server";

/** 上传文件名 → 项目壳名称：去掉包后缀；去完为空时用固定名。 */
function shellNameFromFileName(fileName: string): string {
  const name = fileName
    .replace(/\.muvka\.zip$/i, "")
    .replace(/\.zip$/i, "")
    .trim();
  return name || "Imported project";
}

/**
 * 输出：202 `{ projectId, taskId }`。
 * 错误：401；404 `not_found`；409 `upload_incomplete`；400 `invalid_input`；500 `import_enqueue_failed`。
 */
export async function POST(_req: Request, { params }: { params: Promise<{ uploadId: string }> }) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { uploadId } = await params;
  const complete = assertUploadComplete(userId, uploadId);
  if (!complete.ok) {
    return NextResponse.json(
      { error: complete.code },
      { status: UPLOAD_FAILURE_STATUS[complete.code] },
    );
  }
  const { db, taskCenter } = serverContext();
  const operation = () => ({
    actor: "user" as const,
    source: "api" as const,
    operationId: newId("op"),
  });
  const shell = createImportShellProject(
    db,
    { projectId: "", ...operation() },
    { name: "Imported project", ownerUserId: userId },
  );
  const finalized = finalizeUpload({ userId, uploadId, projectId: shell.id });
  if (!finalized.ok) {
    markProjectImportState(db, shell.id, "failed");
    return NextResponse.json(
      { error: finalized.code },
      { status: UPLOAD_FAILURE_STATUS[finalized.code] },
    );
  }
  try {
    const renamed = updateProject(db, { projectId: shell.id, ...operation() }, userId, shell.id, {
      name: shellNameFromFileName(finalized.value.fileName),
    });
    if (!renamed.ok) throw new Error(renamed.code);
    const task = enqueueProjectArchiveImport(taskCenter, {
      projectId: shell.id,
      ownerUserId: userId,
      source: { kind: "archive", stagedPath: toDataRef(finalized.value.archivePath) },
    });
    return NextResponse.json({ projectId: shell.id, taskId: task.id }, { status: 202 });
  } catch {
    markProjectImportState(db, shell.id, "failed");
    return NextResponse.json({ error: "import_enqueue_failed" }, { status: 500 });
  }
}
