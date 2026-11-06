/**
 * 单条排队输入的两个动作：标为引导（PATCH）与取回 / 删除（DELETE）。
 *
 * 数据通道：对话面板排队列表 → 本路由 → `agentQueueCommands`（带 `projectId + sessionId` 条件的行级操作）。
 * 隔离：`requireProject`；条目按项目 + 会话 + id 三键定位，别的项目 / 会话的条目既读不到也改不动，
 * 与「已被取出」一样表现为 404 `queue_item_gone`，不泄漏它是否存在。
 * 不变量：取出是 `DELETE … RETURNING` 单条语句，已被回合注入或已被续跑取走的条目拿不回来。
 */

import { serverContext } from "@/lib/server/context";
import {
  markAgentQueueSteer,
  retrieveAgentQueueItem,
} from "@/lib/server/dataObjects/agentQueueCommands";
import { requireProject } from "@/lib/server/guard";
import { LOGIN_BODY_MAX_BYTES, RequestBodyError, readJsonBody } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { z } from "zod";

type Context = { params: Promise<{ projectId: string; itemId: string }> };

/** 标引导只有单向的 `steer: true`（排队 → 引导），没有取消引导。 */
const SteerBody = z.object({ sessionId: z.string().min(1), steer: z.literal(true) });

/**
 * 把排队条目标为引导，回合在下一个工具轮边界注入它。
 *
 * 鉴权与隔离：`requireProject`。输入：body 由 `SteerBody` 校验，上限 16 KiB。
 * 成功：200 `{ item }`（重复标记幂等）。错误：400 `invalid_input`；404 `not_found`（项目）/
 * `queue_item_gone`（条目已被注入或续跑取走，或不属于该项目 / 会话）。
 * 副作用：改一行 `steer` 列。
 */
export async function PATCH(req: Request, ctx: Context) {
  const { projectId, itemId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  let raw: unknown;
  try {
    raw = await readJsonBody(req, LOGIN_BODY_MAX_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyError)
      return NextResponse.json({ error: error.code }, { status: error.status });
    throw error;
  }
  const parsed = SteerBody.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const result = markAgentQueueSteer(serverContext().db, {
    projectId,
    sessionId: parsed.data.sessionId,
    itemId,
  });
  if (result.ok) return NextResponse.json({ item: result.value });
  return NextResponse.json({ error: "queue_item_gone" }, { status: 404 });
}

/**
 * 删除一条排队并返回原文（「取回编辑」与「删除」共用）。
 *
 * 鉴权与隔离：`requireProject`。输入：query `sessionId` 必填。
 * 成功：200 `{ item }`，`item.text` 供客户端放回输入框。错误：400 `session_id_required`；
 * 404 `not_found`（项目）/ `queue_item_gone`。副作用：删一行。
 */
export async function DELETE(req: Request, ctx: Context) {
  const { projectId, itemId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const sessionId = new URL(req.url).searchParams.get("sessionId");
  if (!sessionId) return NextResponse.json({ error: "session_id_required" }, { status: 400 });
  const result = retrieveAgentQueueItem(serverContext().db, { projectId, sessionId, itemId });
  if (result.ok) return NextResponse.json({ item: result.value });
  return NextResponse.json({ error: "queue_item_gone" }, { status: 404 });
}
