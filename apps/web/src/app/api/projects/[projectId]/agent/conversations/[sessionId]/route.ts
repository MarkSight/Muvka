/**
 * 会话删除入口：先停掉该会话正在跑的轮次，再软删会话行、清排队、回收进程缓存。
 *
 * 数据通道：会话侧栏的删除动作 → 本路由 → `agentConversationRuntime`（取消并等清理落地）→
 * `agentConversations`（软删）→ `agentQueueCommands`（清队列）→ `agent`（回收进程内会话缓存）。
 * 隔离：`requireProject`；每个 owner 调用都带 `projectId`，别的项目的 sessionId 按不存在处理。
 * 不变量：顺序固定为 取消 → 软删 → 清队列 → 回收缓存（`agentStreamLifecycle.test.ts` 断言了取消先于软删）。
 * 取消在先，否则运行中的轮次会在删除之后继续写转写，把已删会话重新写活；回收缓存在最后，
 * 此时没有轮次再会用到这个实例，已停掉的空闲计时器也不会对已删会话发起 LLM 维护。
 */

import { evictAgentSessionRuntime } from "@/lib/server/agent";
import { agentTurnRegistry } from "@/lib/server/agentConversationRuntime";
import { deleteAgentConversation } from "@/lib/server/agentConversations";
import { serverContext } from "@/lib/server/context";
import { clearAgentQueue } from "@/lib/server/dataObjects/agentQueueCommands";
import { requireProject } from "@/lib/server/guard";
import { NextResponse } from "next/server";

/**
 * 删除一个会话：先取消它正在跑的轮次（等运行时清理完成），再软删会话行、清排队、回收进程缓存。
 *
 * 鉴权与隔离：`requireProject`；删除按项目定位，别人的会话删不到。
 * 输入：无 body；路径参数 `sessionId`。
 * 成功：`{ok: true}`，并修正活跃会话指针（改指最近一条剩余会话，没有就清空）。
 * 错误：项目不可见、会话不存在或已经被删过都是 404 `not_found`。
 * 副作用与幂等：软删只把 `deletedAt` 置成当前毫秒时间戳，行与转写保留；排队行删除；重复删除返回 404。
 */
export async function DELETE(
  _req: Request,
  ctx: { params: Promise<{ projectId: string; sessionId: string }> },
) {
  const { projectId, sessionId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  await agentTurnRegistry.cancelAndWait(projectId, sessionId);
  if (!deleteAgentConversation(projectId, sessionId)) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  clearAgentQueue(serverContext().db, { projectId, sessionId });
  evictAgentSessionRuntime(projectId, sessionId);
  return NextResponse.json({ ok: true });
}
