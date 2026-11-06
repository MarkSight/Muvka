/**
 * 单个导入上传的状态与取消：`GET`（断点续传）与 `DELETE`（删暂存）。
 * 隔离：上传归属当前用户，别人的 uploadId 一律 404。
 */
import { currentUserId } from "@/lib/server/auth";
import {
  UPLOAD_FAILURE_STATUS,
  deleteUpload,
  getUploadStatus,
} from "@/lib/server/projectArchive/uploads";
import { NextResponse } from "next/server";

type Context = { params: Promise<{ uploadId: string }> };

/**
 * 已收到哪些块，客户端据此只补传缺的。
 * 输出：200 `{ received: number[], byteLength }`；错误：401；404 `not_found`。
 */
export async function GET(_req: Request, { params }: Context) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const status = getUploadStatus(userId, (await params).uploadId);
  if (!status.ok) {
    return NextResponse.json(
      { error: status.code },
      { status: UPLOAD_FAILURE_STATUS[status.code] },
    );
  }
  return NextResponse.json({
    received: status.value.received,
    byteLength: status.value.byteLength,
  });
}

/** 取消上传并删暂存。输出：204；错误：401；404 `not_found`。 */
export async function DELETE(_req: Request, { params }: Context) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const removed = deleteUpload(userId, (await params).uploadId);
  if (!removed.ok) {
    return NextResponse.json(
      { error: removed.code },
      { status: UPLOAD_FAILURE_STATUS[removed.code] },
    );
  }
  return new NextResponse(null, { status: 204 });
}
