/**
 * 项目包导入的上传入口：建一个分块上传（`POST /api/project-imports`）。
 *
 * 数据通道：客户端先建上传拿 `uploadId` → 按 `chunkBytes` 逐块 `POST …/chunks` →
 * `POST …/commit` 触发导入。暂存与校验在 `projectArchive/uploads.ts`，本路由只做鉴权与协议映射。
 * 隔离：上传归属 `currentUserId`；未登录 401。
 */
import { currentUserId } from "@/lib/server/auth";
import { UPLOAD_FAILURE_STATUS, createUpload } from "@/lib/server/projectArchive/uploads";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { z } from "zod";

const CreateUploadSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  byteLength: z.number().int().positive(),
});

/**
 * 建上传。
 *
 * 输入：JSON `{ fileName, byteLength }`。
 * 输出：201 `{ uploadId, chunkBytes, chunkCount }`。
 * 错误：401 `unauthorized`；400 `invalid_input`；413 `archive_too_large`；507 `archive_disk_space`
 * （可用磁盘低于 `byteLength × 2 + 1 GiB`）。
 * 副作用：在 Data Root 下建暂存目录，并清掉本人超过 24 h 未完成的上传。
 */
export async function POST(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = CreateUploadSchema.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  const created = createUpload({ userId, ...parsed.data });
  if (!created.ok) {
    return NextResponse.json(
      { error: created.code },
      { status: UPLOAD_FAILURE_STATUS[created.code] },
    );
  }
  const { uploadId, chunkBytes, chunkCount } = created.value;
  return NextResponse.json({ uploadId, chunkBytes, chunkCount }, { status: 201 });
}
