/**
 * 生产运行的控制入口：暂停、恢复、取消。
 *
 * 数据通道：运行面板 → 本路由 → `productionRunCommands.controlRun`（运行时与操作/事件行的唯一写者）
 * → `production_reconciler` 按事件唤醒后续调度。
 * 边界：本层不推进运行状态机，也不建任务；动作合法性、终态保护与 CAS 都在 owner 里。
 * 鉴权与隔离：`requireProject`；`controlRun` 再比 `context.projectId` 与运行行，别家项目按 `not_found` 处理。
 */
import { serverContext } from "@/lib/server/context";
import { type DomainFailure, createOperationContext } from "@/lib/server/dataObjects/contracts";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { controlRun } from "@/lib/server/dataObjects/productionRunCommands";
import { requireProject } from "@/lib/server/guard";
import { RequestBodyError, readJsonBody } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { z } from "zod";

const MAX_BODY_BYTES = 32 * 1024;
type Params = { params: Promise<{ projectId: string; runId: string }> };

/**
 * 控制动作请求体：只有暂停、恢复、取消三个动作；`start` 不在这里，走 `production-runs` 集合路由。
 */
const ActionBody = z
  .object({
    action: z.enum(["pause", "resume", "cancel"]),
    /** 记进 `controlIntent` 与 `run_paused`/`run_resumed`/`run_cancelled` 事件，供审计与界面展示。 */
    reason: z.string().max(2000).optional(),
    /** 客户端读到的运行修订号；给了就做 CAS，运行已被别处改动时返回可重试的 `version_conflict`。 */
    expectedRevision: z.number().int().nonnegative().optional(),
  })
  .strict();

/** 固定 400 构造器；目前 POST 直接内联返回，这个函数没有调用点。 */
function invalidInput() {
  return NextResponse.json({ error: "invalid_input" }, { status: 400 });
}

/** 把领域失败翻成响应；状态码由 {@link domainErrorStatus} 决定，`retryable` 原样透传。 */
function domainFailureResponse(failure: DomainFailure) {
  return NextResponse.json(
    {
      error: failure.code,
      message: failure.message,
      retryable: failure.retryable,
      ...(failure.details === undefined ? {} : { details: failure.details }),
    },
    { status: domainErrorStatus(failure.code) },
  );
}

/** 每次控制请求一个新 operationId，让事件行能追溯到具体这一次请求。 */
function operationContext(projectId: string) {
  return createOperationContext({
    projectId,
    actor: "user",
    source: "api",
    operationId: `run-action-${crypto.randomUUID()}`,
  });
}

/**
 * 提交一个运行控制动作。
 *
 * 鉴权与隔离：`requireProject`，再由 `controlRun` 按 `projectId` 复查目标运行。
 * 输入：body 为上方 `ActionBody`（`packages/shared` 的 `ControlRunInputSchema` 是命令层的同构契约）；
 * `runId` 取自路径，不校验格式，最终由 owner 查行。
 * 输出：`{run: {id, status, revision, updatedAtMs}}`，`updatedAtMs` 单位毫秒。
 * 错误：404 `not_found`（项目不可见、运行不存在或不属于本项目）；400 `invalid_input`（body 非法）、
 * `invalid_transition`（已 completed/cancelled 的运行不能再改）；409 `version_conflict`。
 * 副作用：改运行行（status/revision/controlIntent）并追加一条运行事件，由事件驱动后续调度；
 * 不直接建任务。
 * 幂等：语义上按「动作 + `expectedRevision`」判定；对已取消的运行重复 `cancel` 是空操作，原样返回该行。
 */
export async function POST(request: Request, context: Params) {
  const { projectId, runId } = await context.params;
  const project = await requireProject(projectId);
  if (!project) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  let raw: unknown;
  try {
    raw = await readJsonBody(request, MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyError) {
      return NextResponse.json({ error: error.code }, { status: error.status });
    }
    throw error;
  }

  const parsed = ActionBody.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { db } = serverContext();
  const ownerContext = operationContext(projectId);
  const contextWithRevision =
    parsed.data.expectedRevision === undefined
      ? ownerContext
      : { ...ownerContext, expectedVersion: parsed.data.expectedRevision };

  const controlInput = {
    runId,
    action: parsed.data.action,
    reason: parsed.data.reason,
    actor: "user",
  };

  const result = controlRun(db, contextWithRevision, controlInput);

  if (!result.ok) {
    return domainFailureResponse(result);
  }

  return NextResponse.json({
    run: {
      id: result.value.run.id,
      status: result.value.run.status,
      revision: result.value.run.revision,
      updatedAtMs: result.value.run.updatedAt,
    },
  });
}
