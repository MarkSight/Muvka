/**
 * 创作线程集合入口：新建线程与分页列出当前用户可见的线程。
 *
 * 鉴权与隔离：当前用户取自会话；项目类型的 scope 在解析前先过 `requireProject`，
 * 已删、他人的与不存在的项目统一读作 404。
 * 边界：本路由只解析输入、授权并转发给 `creationThreadCommands`，业务 SQL 不落在路由里。
 * 不变量：归属永远来自会话，客户端传的 `userId`/`scopeId`/`projectId` 被 strict schema 拒绝（D-022）。
 */

import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import type { DomainFailure } from "@/lib/server/dataObjects/contracts";
import {
  createCreationThread,
  listCreationThreads,
} from "@/lib/server/dataObjects/creationThreadCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { CreationScopeSelectionSchema } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

const CreateThreadBodySchema = z
  .object({
    scope: CreationScopeSelectionSchema,
    title: z.string().optional(),
    forkedFromThreadId: z.string().min(1).max(128).optional(),
    // 创建意图键由命令 owner 绑定认证 userId、作用域和归一创建内容。
    requestId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

const LIST_DEFAULT_LIMIT = 30;
/** 与命令层的夹取上限一致，超过即 400，而不是静默截断。 */
const LIST_MAX_LIMIT = 50;

/** 域失败码到 HTTP 状态：not_found 404，operation_failed 500，version_conflict 409，其余 400。 */
function domainErrorResponse(result: DomainFailure) {
  const status =
    result.code === "not_found"
      ? 404
      : result.code === "operation_failed"
        ? 500
        : result.code === "version_conflict"
          ? 409
          : 400;
  return NextResponse.json({ error: result.code }, { status });
}

/**
 * 新建创作线程。
 *
 * 鉴权与隔离：当前用户；项目 scope 先过 `requireProject`，项目不可见返回 404 `not_found`。
 * 输入：body 为 `CreateThreadBodySchema`（strict）。
 * 成功返回 `{ thread }`；非法输入 400 `invalid_input`（带 `fields`）；命令失败按
 * `not_found` 404、`operation_failed` 500、`version_conflict` 409、其余 400 映射。
 * 副作用：写入线程行，scope 由服务端解析；同用户 requestId 原样重放复用线程，内容变化返回 409；
 * 无 requestId 保留每次新建行为。已删除线程不会因重放复活。
 */
export async function POST(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = CreateThreadBodySchema.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { scope, title, forkedFromThreadId, requestId } = parsed.data;
  // D-004/D-022：项目选择必须先过 requireProject 归属校验，才轮到 resolveCreationScope。
  // 项目 scope 行以 projectId 为键，这道校验是调用方与别人项目 scope 之间唯一的屏障；
  // 已删、他人与不存在的项目三者不可区分，一律 404。
  if (scope.kind === "project") {
    const project = await requireProject(scope.projectId);
    if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const { db } = serverContext();
  const result = createCreationThread(db, {
    userId,
    selection: scope,
    title,
    forkedFromThreadId,
    requestId,
  });
  if (!result.ok) return domainErrorResponse(result);
  return NextResponse.json({ thread: result.value });
}

/**
 * 分页列出当前用户可见的线程。
 *
 * 鉴权与隔离：当前用户；只含自己的私人作用域与名下未删除项目的项目作用域。
 * 输入：query `limit`（默认 30，允许 1..50，越界或非整数 400）、`cursor`、`query`、
 * `deleted`（只接受 `true`/`false`，其他值 400）。
 * 成功返回 `{ items, nextCursor }`；形状合法但过期的游标仍是有效键位标记，
 * 形状非法的游标由命令层返回 `invalid_input` → 400。
 */
export async function GET(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const url = new URL(req.url);
  const limitParam = url.searchParams.get("limit");
  let limit = LIST_DEFAULT_LIMIT;
  if (limitParam !== null) {
    const value = Number(limitParam);
    if (!Number.isSafeInteger(value) || value < 1 || value > LIST_MAX_LIMIT) {
      return NextResponse.json({ error: "invalid_input" }, { status: 400 });
    }
    limit = value;
  }
  const deletedParam = url.searchParams.get("deleted");
  if (deletedParam !== null && deletedParam !== "true" && deletedParam !== "false") {
    return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  }

  const { db } = serverContext();
  const result = listCreationThreads(db, {
    userId,
    // 形状合法但过期的游标继续当键位标记用；形状非法由命令层报 `invalid_input` → 400。
    cursor: url.searchParams.get("cursor") ?? undefined,
    limit,
    query: url.searchParams.get("query")?.trim() || undefined,
    includeDeleted: deletedParam === "true",
  });
  if (!result.ok) return domainErrorResponse(result);
  return NextResponse.json({ items: result.value.items, nextCursor: result.value.nextCursor });
}
