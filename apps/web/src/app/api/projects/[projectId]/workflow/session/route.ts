/**
 * 项目工作流会话的读写出口：「继续上次」的锚点与各集的轨道模式。
 *
 * 数据通道：工作流引导组件 → 本模块 → `lib/server/workflowGuide.ts`（会话存在 `settings` 表里，
 * 键由 `workflowSessionKey` 生成）→ 前端横幅/待办面板。
 * 不变量：GET 与 PUT 返回同一形状（会话 + `anchorTargetExists` + `anchorDescription`），客户端一套解析；
 * 读取失败一律退化成空会话或 500，不因为引导数据损坏而挡住页面。
 * 被 `apps/web/src/app/api/projects/[projectId]/workflow/workflow.routes.test.ts` 按源码文本扫描：
 * 必须保留 `requireProject`、`readWorkflowSession`、`writeWorkflowSession` 与
 * `WorkflowSessionSchema.partial()` 的调用形态。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import {
  readWorkflowSession,
  workflowAnchorDescription,
  workflowAnchorTargetExists,
  writeWorkflowSession,
} from "@/lib/server/workflowGuide";
import { WorkflowSessionSchema } from "@markartland/shared";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string }> };

/**
 * 读项目工作流会话。
 *
 * 鉴权与隔离：`requireProject`。
 * 输入：无。
 * 输出：会话字段（`anchor`、`trackModeByEpisode`）外加 `anchorTargetExists`——没有锚点时固定为
 * `true`（不适用「内容已不可用」），`anchorDescription` 为 null。
 * 错误：项目不可见 404 `not_found`；读取抛错时 500 `workflow_session_unavailable`。
 * 副作用：无。会话行缺失或值损坏时返回空会话，不报错也不清理损坏值。
 */
export async function GET(_req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  try {
    const db = serverContext().db;
    const session = readWorkflowSession(db, projectId);
    return NextResponse.json({
      ...session,
      anchorTargetExists: session.anchor
        ? workflowAnchorTargetExists(db, projectId, session.anchor)
        : true,
      anchorDescription: session.anchor
        ? workflowAnchorDescription(db, projectId, session.anchor)
        : null,
    });
  } catch {
    return NextResponse.json({ error: "workflow_session_unavailable" }, { status: 500 });
  }
}

/**
 * 部分更新项目工作流会话，返回落库后的完整形状（与 GET 同形状）。
 *
 * 鉴权与隔离：`requireProject`。
 * 输入：body 为 `WorkflowSessionSchema.partial()`（`packages/shared/src/workflowGuide.ts`）；字段级
 * 语义由 `writeWorkflowSession` 决定：`anchor` 省略时保留原锚点、传 `null` 才清空，
 * `trackModeByEpisode` 按键合并而不是整体替换。
 * 输出：与 GET 一致，`anchorTargetExists` 以写入后的锚点重算。
 * 错误：项目不可见 404 `not_found`；400 `invalid_input`（body 不合法，附 `fields`）；写入抛错时
 * 500 `workflow_session_unavailable`。
 * 副作用：写一行 `settings`（读改写）。锚点带写入时间，比库中已存锚点旧的位置会被丢弃并改回已存值，
 * 用来挡住乱序到达的请求。
 */
export async function PUT(req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const parsed = WorkflowSessionSchema.partial().safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  try {
    const db = serverContext().db;
    const session = writeWorkflowSession(db, projectId, parsed.data);
    return NextResponse.json({
      ...session,
      anchorTargetExists: session.anchor
        ? workflowAnchorTargetExists(db, projectId, session.anchor)
        : true,
      anchorDescription: session.anchor
        ? workflowAnchorDescription(db, projectId, session.anchor)
        : null,
    });
  } catch {
    return NextResponse.json({ error: "workflow_session_unavailable" }, { status: 500 });
  }
}
