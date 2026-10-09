/**
 * 单集连贯性自动修复的入口：GET 出计划（dry-run），POST 执行免费结构修复（2026-10-09
 * 连贯性确认记忆与自动修复设计 D-03/D-05）。
 *
 * 数据通道：连贯性面板 → 本路由 → `dataObjects/continuityAutoRepair`（计划/执行 owner）。
 * 生成类修复只随计划返回目标清单，由面板复用既有生成路由派发——本路由不创建任务、
 * 不直写表，模型路由与计费语义全部留在原路径。
 * 不变量：执行落地前服务端重新计算计划（不信任客户端回传）；`confirmed` 必须是严格布尔
 * 真值（与准入同一口径，字符串 "true" 不放行）；审计不可用时计划与执行都拒绝（409）。
 */
import { serverContext } from "@/lib/server/context";
import {
  executeContinuityAutoRepair,
  planContinuityAutoRepair,
} from "@/lib/server/dataObjects/continuityAutoRepair";
import { type OperationContext, createOperationContext } from "@/lib/server/dataObjects/contracts";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string; episodeId: string }> };

/** 执行请求体：只收显式确认；多余字段被 `strict` 拒绝。 */
const ExecuteBody = z
  .object({
    confirmed: z.literal(true),
  })
  .strict();

/** 与同目录 continuity 路由一致的命令上下文构造。 */
function context(projectId: string, episodeId: string): OperationContext {
  return createOperationContext({
    projectId,
    actor: "user",
    source: "api",
    operationId: `episode-continuity-auto-repair-${episodeId}-${crypto.randomUUID()}`,
  });
}

/** 把领域失败按 {@link domainErrorStatus} 的固定映射翻成响应。 */
function failureResponse(result: {
  code: Parameters<typeof domainErrorStatus>[0];
  message: string;
}) {
  return NextResponse.json(
    { error: result.code, message: result.message },
    { status: domainErrorStatus(result.code) },
  );
}

/**
 * 读某集的自动修复计划（dry-run）。
 *
 * 鉴权：`requireProject`，不可见即 404；审计不可用返回 409 `continuity_unavailable`。
 * 输出：`{ plan }`，`freeActions`/`generationActions`/`manualItems` 三组互斥。
 */
export async function GET(_req: Request, ctx: Params) {
  const { projectId, episodeId } = await ctx.params;
  if (!(await requireProject(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const { db } = serverContext();
  const result = planContinuityAutoRepair(db, { projectId, episodeId });
  if (!result.ok) return failureResponse(result);
  return NextResponse.json({ plan: result.value });
}

/**
 * 执行自动修复：免费结构修复逐条落地，并按修复后的实时审计写确认记忆。
 *
 * 鉴权：`requireProject`；body 由 `ExecuteBody` 校验（未确认一律 400，不做任何变更）。
 * 输出：`{ execution }`——`freeActionResults`/`failures` 逐条结果与 `ack`；生成派发清单在
 * `execution.plan.generationActions`，由面板继续调用既有生成路由。
 * 错误：400 `invalid_input`、404 `not_found`、409 `continuity_unavailable`、500 `operation_failed`。
 */
export async function POST(req: Request, ctx: Params) {
  const { projectId, episodeId } = await ctx.params;
  if (!(await requireProject(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const parsed = ExecuteBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const { db } = serverContext();
  const result = executeContinuityAutoRepair(db, context(projectId, episodeId), {
    projectId,
    episodeId,
  });
  if (!result.ok) return failureResponse(result);
  return NextResponse.json({ execution: result.value });
}
