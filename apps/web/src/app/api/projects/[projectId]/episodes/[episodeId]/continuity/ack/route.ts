/**
 * 单集连贯性确认记忆的写入入口（2026-10-09 连贯性确认记忆与自动修复设计 D-02）。
 *
 * 数据通道：生成被 409 `continuity_confirmation_required` 拦下、用户在确认框点了确认之后，
 * 页面调本路由落 ack；`admitEpisodeContinuity` 下次遇到同一批 finding 时据此免弹窗。
 * 边界：本路由不写业务表，只编排只读审计与 ack 命令——指纹由服务端用「当前」审计实时计算
 * （`fingerprintContinuityAudit`），请求体刻意为空，客户端传什么都不参与判定；
 * `writeEpisodeContinuityAck` 是纯写命令（刻不 import 审计模块，避免审计 → 绑定解析 → 命令的环）。
 * 不变量：审计不可用时拒绝写（409 `continuity_unavailable`）——没有可信 finding 就没有可确认对象；
 * 重复确认同指纹幂等（`reused: true`）。
 */
import { serverContext } from "@/lib/server/context";
import { auditEpisodeContinuity, fingerprintContinuityAudit } from "@/lib/server/continuityAudit";
import { writeEpisodeContinuityAck } from "@/lib/server/dataObjects/continuityCommands";
import { type OperationContext, createOperationContext } from "@/lib/server/dataObjects/contracts";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { requireProject } from "@/lib/server/guard";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string; episodeId: string }> };

/** 与同目录 continuity 路由一致的命令上下文构造。 */
function context(projectId: string, episodeId: string): OperationContext {
  return createOperationContext({
    projectId,
    actor: "user",
    source: "api",
    operationId: `episode-continuity-ack-${episodeId}-${crypto.randomUUID()}`,
  });
}

/**
 * 落一次确认记忆。
 *
 * 鉴权：`requireProject`，不可见即 404；命令层再校验分集归属并读出当前档位。
 * 输出：`{ ack, reused }`；`reused` 表示指纹未变、没有实际写入。
 * 错误：404 `not_found`（分集不存在或不属于项目）、409 `continuity_unavailable`（审计不可用，
 * 没有可确认的对象）、500 `operation_failed`（档位解析失败）。
 */
export async function POST(_req: Request, ctx: Params) {
  const { projectId, episodeId } = await ctx.params;
  if (!(await requireProject(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const { db } = serverContext();
  const audit = auditEpisodeContinuity(db, { projectId, episodeId });
  if (audit.status === "unavailable") {
    return NextResponse.json(
      { error: "continuity_unavailable", message: "Continuity audit is unavailable" },
      { status: domainErrorStatus("continuity_unavailable") },
    );
  }
  const result = writeEpisodeContinuityAck(db, context(projectId, episodeId), {
    scriptEpisodeId: episodeId,
    fingerprint: fingerprintContinuityAudit(audit),
  });
  if (!result.ok) {
    return NextResponse.json(
      { error: result.code, message: result.message },
      { status: domainErrorStatus(result.code) },
    );
  }
  return NextResponse.json({ ack: result.value, reused: result.reused });
}
