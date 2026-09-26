/**
 * 单个创作线程的详情、补丁与软删除入口。
 *
 * 鉴权与隔离：当前用户取自会话；不可见（他人的、已软删的、不存在的）线程统一读作 404，
 * 跨用户探测学不到东西。可见性判定在 `creationThreadCommands` 内完成，本路由不直接读表。
 * 边界：永久删除（purge 预览与提交）属于资产生命周期 owner，本路由只软删除（D-015），
 * 被引用的媒体版本保持完整。
 * 不变量：线程 scope 创建后不可变（D-004），归属一律取自会话，body 里出现
 * `scopeId`/`projectId`/`userId` 会被 strict schema 拒绝。
 */

import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import type { DomainFailure } from "@/lib/server/dataObjects/contracts";
import {
  getCreationThreadForUser,
  patchCreationThread,
  softDeleteCreationThread,
} from "@/lib/server/dataObjects/creationThreadCommands";
import { listGenerationRequestsForThread } from "@/lib/server/dataObjects/generationRequestCommands";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ threadId: string }> };

/** body 只接受标题、收藏、归档：归属与 scope 由会话决定，strict 模式下伪造字段直接报错。 */
const PatchThreadBodySchema = z
  .object({
    title: z.string().optional(),
    favorite: z.boolean().optional(),
    archive: z.boolean().optional(),
  })
  .strict();

/** 域失败码到 HTTP 状态的统一映射：`not_found` 404，`operation_failed` 500，其余 400。 */
function domainErrorResponse(result: DomainFailure) {
  const status = result.code === "not_found" ? 404 : result.code === "operation_failed" ? 500 : 400;
  return NextResponse.json({ error: result.code }, { status });
}

/**
 * 读单个线程。
 *
 * 鉴权与隔离：当前用户；不可见线程 404 `not_found`。
 * 输入：query `requests=1` 才附带请求摘要，游标 `cursor` 与 `limit`（默认 40，非安全整数回落 40）。
 * 成功返回 `{ thread }` 或 `{ thread, requests }`；请求摘要失败（含非法游标）按命令层的失败
 * 原样返回错误码、状态固定 404。
 */
export async function GET(req: Request, ctx: Params) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { threadId } = await ctx.params;
  const { db } = serverContext();
  const result = getCreationThreadForUser(db, userId, threadId);
  if (!result.ok) return domainErrorResponse(result);
  // `requests=1` 才展开请求摘要：时间线分页靠它，摘要已做归属校验且游标稳定（C-003）。
  const url = new URL(req.url);
  if (url.searchParams.get("requests") === "1") {
    const cursor = url.searchParams.get("cursor") ?? undefined;
    const limitParam = Number(url.searchParams.get("limit") ?? "40");
    const limit = Number.isSafeInteger(limitParam) ? limitParam : 40;
    const requests = listGenerationRequestsForThread(db, userId, threadId, { cursor, limit });
    if (!requests.ok) return NextResponse.json({ error: requests.kind }, { status: 404 });
    return NextResponse.json({ thread: result.value, requests: requests.page });
  }
  return NextResponse.json({ thread: result.value });
}

/**
 * 修改线程标题、收藏与归档标记。
 *
 * 鉴权与隔离：当前用户；不可见线程 404 `not_found`。body 为 `PatchThreadBodySchema`（strict）。
 * 成功返回 `{ thread }`；非法输入 400 `invalid_input`（带 `fields`）；命令失败按
 * `not_found` 404、`operation_failed` 500、其余 400 映射。
 * 副作用：只改写线程自身字段，不动 scope、媒体版本与成员关系。
 */
export async function PATCH(req: Request, ctx: Params) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = PatchThreadBodySchema.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const { threadId } = await ctx.params;
  const { db } = serverContext();
  const result = patchCreationThread(db, userId, threadId, parsed.data);
  if (!result.ok) return domainErrorResponse(result);
  return NextResponse.json({ thread: result.value });
}

/**
 * 软删除线程。
 *
 * 鉴权与隔离：当前用户；不可见线程 404 `not_found`。成功返回 `{ deleted: true }`。
 * 副作用：只把线程行标记为已删除（D-015），媒体版本与成员关系不动；永久删除的预览与提交
 * 属于资产生命周期 owner，本路由刻意不接 `?purge=<token>`。
 */
export async function DELETE(_req: Request, ctx: Params) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { threadId } = await ctx.params;
  const { db } = serverContext();
  const result = softDeleteCreationThread(db, userId, threadId);
  if (!result.ok) return domainErrorResponse(result);
  return NextResponse.json({ deleted: true });
}
