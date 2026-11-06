/**
 * 试生成结果文件的受控下发（模型参数设计 D-1212）：只有试生成的所有者能取到字节。
 *
 * 鉴权与隔离：当前用户；非本人、不存在、行上没有结果、文件已不在磁盘上，一律 404 `not_found`，
 * 不区分原因。结果是诊断产物，不登记媒体版本，所以只经本路由下发，且 `Cache-Control: private, no-store`。
 * 成功 200 字节流，`Content-Type` 取自行上记录的结果类型。
 */
import { createReadStream, statSync } from "node:fs";
import { Readable } from "node:stream";
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { getTrialForUser } from "@/lib/server/dataObjects/providerTrialCommands";
import { resolveDataPath } from "@muvka/db";
import { NextResponse } from "next/server";

export async function GET(_req: Request, ctx: { params: Promise<{ trialId: string }> }) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { trialId } = await ctx.params;
  const { db } = serverContext();

  const found = getTrialForUser(db, userId, trialId);
  const trial = found.ok ? found.value : null;
  if (!trial?.resultRef || !trial.resultMediaType) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  let size: number;
  let path: string;
  try {
    path = resolveDataPath(trial.resultRef);
    size = statSync(path).size;
  } catch {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const body = Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>;
  return new Response(body, {
    headers: {
      "Content-Type": trial.resultMediaType,
      "Content-Length": String(size),
      "Cache-Control": "private, no-store",
    },
  });
}
