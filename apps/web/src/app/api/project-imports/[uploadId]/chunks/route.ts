/**
 * 上传一块项目包：multipart `{ index, chunk }`，按 `index × chunkBytes` 定位写入暂存文件。
 * 单块 ≤ 16 MiB，整个请求体落在写请求上限（32 MiB）之内，不放宽 middleware 边界。
 */
import { currentUserId } from "@/lib/server/auth";
import {
  PROJECT_ARCHIVE_UPLOAD_CHUNK_BYTES,
  UPLOAD_FAILURE_STATUS,
  receiveUploadChunk,
} from "@/lib/server/projectArchive/uploads";
import { RequestBodyError, readFormDataBody } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";

/** multipart 的字段与边界开销，加在单块之上作为请求体读取上限。 */
const MULTIPART_OVERHEAD_BYTES = 1024 * 1024;

/**
 * 输入：multipart 字段 `index`（块序号）与 `chunk`（文件）。
 * 输出：200 `{ received }`（已收块序号，升序）。
 * 错误：401；404 `not_found`（上传不存在或不属于当前用户）；400 `invalid_input`（序号非法或缺字段）、
 * `chunk_length_mismatch`（块长度不等于期望值，末块例外于「剩余字节数」）；413 `payload_too_large`。
 * 副作用：写 `archive.part` 对应偏移与 `upload.json`；同一块重复上传覆盖，幂等。
 */
export async function POST(req: Request, { params }: { params: Promise<{ uploadId: string }> }) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  let form: FormData;
  try {
    form = await readFormDataBody(
      req,
      PROJECT_ARCHIVE_UPLOAD_CHUNK_BYTES + MULTIPART_OVERHEAD_BYTES,
    );
  } catch (error) {
    if (error instanceof RequestBodyError) {
      return NextResponse.json({ error: error.code }, { status: error.status });
    }
    return NextResponse.json({ error: "invalid_multipart" }, { status: 400 });
  }
  const index = Number(form.get("index"));
  const chunk = form.get("chunk");
  if (!(chunk instanceof File))
    return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  const received = receiveUploadChunk({
    userId,
    uploadId: (await params).uploadId,
    index,
    bytes: new Uint8Array(await chunk.arrayBuffer()),
  });
  if (!received.ok) {
    return NextResponse.json(
      { error: received.code },
      { status: UPLOAD_FAILURE_STATUS[received.code] },
    );
  }
  return NextResponse.json({ received: received.value.received });
}
