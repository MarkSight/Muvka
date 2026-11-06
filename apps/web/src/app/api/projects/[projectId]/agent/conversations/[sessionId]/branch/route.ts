/**
 * 会话分支：把会话复制到所选消息所在轮次结束为止，得到一条新会话并设为活跃。
 *
 * 数据通道：对话面板「从这里分支」→ 本路由 → `agentConversations.branchAgentSession`（会话复制契约，
 * 同项目共享归档、无内容重写）。路由只做鉴权、校验与协议映射，切点判定与复制都在 owner 里。
 * 隔离：`requireProject`；源会话必须属于该项目且未删除，否则 404 `not_found`；复制只在本项目内。
 * 语义：源会话不变；分支后两会话互不影响；不复制项目状态（创作状态不在会话里）。
 */

import { AgentSessionCopyError, branchAgentSession } from "@/lib/server/agentConversations";
import { normalizeAgentTranscript, transcriptMessageTurnId } from "@/lib/server/agentTranscript";
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { LOGIN_BODY_MAX_BYTES, RequestBodyError, readJsonBody } from "@/lib/server/requestSecurity";
import { agentSessions } from "@muvka/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({
  /** 分支点：该消息所在轮次结束为止的历史会被复制。 */
  throughMessageId: z.string().min(1),
  /** 新会话标题（前端按 `agentBranchTitle` 组好）；缺省沿用源标题。 */
  title: z.string().trim().min(1).max(80).optional(),
});

/**
 * 从会话的某条消息分支出一条新会话。
 *
 * 鉴权与隔离：`requireProject`；源会话按项目定位。输入：body 由 `Body` 校验，上限 16 KiB。
 * 成功：201 `{ sessionId }`，新会话已设为项目活跃会话。
 * 错误：400 `invalid_input`；404 `not_found`（项目 / 会话）/ `message_not_found`；
 * 409 `branch_point_unavailable`，带 `reason`：`compacted`（所选轮已被压缩）/ `unanchored`
 * （旧历史没有轮次 id）/ `active_turn`（轮次仍在进行）。
 * 副作用：新建一行会话（含钉、候选与共享的归档引用），并改活跃会话指针。
 */
export async function POST(
  req: Request,
  ctx: { params: Promise<{ projectId: string; sessionId: string }> },
) {
  const { projectId, sessionId } = await ctx.params;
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
  const parsed = Body.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { db } = serverContext();
  const row = db
    .select({ transcript: agentSessions.transcript })
    .from(agentSessions)
    .where(
      and(
        eq(agentSessions.projectId, projectId),
        eq(agentSessions.id, sessionId),
        eq(agentSessions.deletedAt, 0),
      ),
    )
    .get();
  if (!row) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const message = normalizeAgentTranscript(row.transcript).messages.find(
    (candidate) => candidate.id === parsed.data.throughMessageId,
  );
  if (!message) return NextResponse.json({ error: "message_not_found" }, { status: 404 });
  const throughTurnId = transcriptMessageTurnId(message);
  if (!throughTurnId) {
    return NextResponse.json(
      { error: "branch_point_unavailable", reason: "unanchored" },
      { status: 409 },
    );
  }

  try {
    const result = await branchAgentSession(db, {
      source: { db, projectId, sessionId },
      target: {
        projectId,
        ...(parsed.data.title ? { title: parsed.data.title } : {}),
        makeActive: true,
      },
      throughTurnId,
    });
    return NextResponse.json({ sessionId: result.sessionId }, { status: 201 });
  } catch (error) {
    if (error instanceof AgentSessionCopyError) {
      if (error.code === "source_not_found") {
        return NextResponse.json({ error: "not_found" }, { status: 404 });
      }
      if (error.code === "turn_not_found") {
        return NextResponse.json({ error: "message_not_found" }, { status: 404 });
      }
      if (error.code === "branch_point_unavailable" || error.code === "active_turn") {
        return NextResponse.json(
          { error: "branch_point_unavailable", reason: error.reason ?? "active_turn" },
          { status: 409 },
        );
      }
    }
    throw error;
  }
}
