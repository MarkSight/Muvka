/**
 * 项目创作计划的读取与首次创建入口（改计划走 `plans/patch`）。
 *
 * 数据通道：计划页 → 本路由 → `creationCommands.createPlanForProject` / `creativePlanCommands` 与
 * `creativePlanReadModel`；计划的持久化信封与版本快照都由这些 owner 负责。
 * 不变量：一个项目同时只有一份当前计划；同一 `requestId` 的重放不会新建第二份。
 * 鉴权与隔离：`requireProject`，读计划与摘要都按 `projectId` 取当前工作区。
 */
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { createPlanForProject } from "@/lib/server/creationCommands";
import { readCreativePlanSummary } from "@/lib/server/creativePlanReadModel";
import { createOperationContext } from "@/lib/server/dataObjects/contracts";
import { readCreativePlan } from "@/lib/server/dataObjects/creativePlanCommands";
import { requireProject } from "@/lib/server/guard";
import { RequestBodyError, readJsonBody } from "@/lib/server/requestSecurity";
import { PlanScenarioSchema } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

/** 建计划请求体上限 32 KiB：一份 brief 最多 2 万字符，加场景与幂等键留有富余。 */
const MAX_BODY_BYTES = 32 * 1024;
type Params = { params: Promise<{ projectId: string }> };

/** 建计划请求体；`scenario` 必须与项目类型一致，`requestId` 是必填的幂等键。 */
const CreateBody = z
  .object({
    scenario: PlanScenarioSchema,
    brief: z.string().trim().min(1).max(20_000),
    title: z.string().trim().min(1).max(200).optional(),
    contentLocale: z.string().trim().min(2).max(32).optional(),
    requestId: z.string().trim().min(1).max(200),
  })
  .strict();

/** 领域错误码到响应：`not_found` → 404，`already_exists` / `version_conflict` → 409，其余 400。 */
function failure(error: { code: string; message: string; retryable?: boolean; details?: unknown }) {
  const status =
    error.code === "not_found"
      ? 404
      : error.code === "already_exists" || error.code === "version_conflict"
        ? 409
        : 400;
  return NextResponse.json(
    {
      error: error.code,
      message: error.message,
      retryable: error.retryable ?? false,
      ...(error.details === undefined ? {} : { details: error.details }),
    },
    { status },
  );
}

/** 把「计划 + 摘要」的读结果翻成响应；任一步失败时按领域错误返回，不返回半个对象。 */
function planResponse(projectId: string, plan: Awaited<ReturnType<typeof readCreativePlan>>) {
  if (!plan.ok) return failure(plan);
  const summary = readCreativePlanSummary(serverContext().db, projectId);
  if (!summary.ok) return failure(summary);
  return NextResponse.json({
    projectId,
    planId: plan.value.plan.planId,
    revision: plan.value.revision,
    scenario: plan.value.scenario,
    summary: summary.value,
  });
}

/**
 * 读当前计划与摘要。
 *
 * 输入：可选 query `planId`；给了且与当前计划不符时按 404 处理，让客户端能发现自己拿的是旧 id。
 * 输出：`{projectId, planId, revision, scenario, summary}`。
 * 错误：404 `not_found`（项目不可见，或项目还没有可用计划——工作区不存在、信封损坏、schema 版本不符
 * 都归为这一种），其余领域错误按 `failure` 映射。
 * 副作用：无。
 */
export async function GET(request: Request, context: Params) {
  const { projectId } = await context.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const plan = readCreativePlan(serverContext().db, projectId);
  const planId = new URL(request.url).searchParams.get("planId");
  if (plan.ok && planId && plan.value.plan.planId !== planId) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  return planResponse(projectId, plan);
}

/**
 * 为项目建一份初始创作计划。
 *
 * 鉴权与隔离：`requireProject`；`createPlanForProject` 再比对上下文项目与入参项目。
 * 输入：body 为 `CreateBody`（`scenario` 取自 `packages/shared` 的 `PlanScenarioSchema`），上限 32 KiB。
 * 输出：`{projectId, planId, revision, scenario, reused, summary}`；`reused` 为 true 时状态码是 200（重放），
 * 真正新建是 201。
 * 错误：404 `not_found`；409 `already_exists`（项目已有计划而 requestId 是新的——改计划必须走补丁）或
 * `version_conflict`（同 requestId 但场景/简介不同）；400 `invalid_input`（body 非法，或 `scenario` 与
 * 项目类型不一致）；body 读取失败透传 `RequestBodyError` 的 code 与状态。
 * 副作用：新建计划骨架并落库（含不可变的初始快照）；不建任务，也不调用 LLM。
 * 幂等：按 `requestId`；同键且关键字段一致时原样返回既有计划。
 */
export async function POST(request: Request, context: Params) {
  const { projectId } = await context.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  let raw: unknown;
  try {
    raw = await readJsonBody(request, MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyError) {
      return NextResponse.json({ error: error.code }, { status: error.status });
    }
    throw error;
  }
  const parsed = CreateBody.safeParse(raw);
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  if (project.projectType !== parsed.data.scenario) {
    return NextResponse.json(
      { error: "invalid_input", message: "plan scenario must match project type" },
      { status: 400 },
    );
  }

  const { db } = serverContext();
  const result = createPlanForProject(
    db,
    createOperationContext({
      projectId,
      actor: "user",
      source: "api",
      operationId: `create-plan-${crypto.randomUUID()}`,
    }),
    { projectId, ...parsed.data },
  );
  if (!result.ok) return failure(result);
  const summaryResult = readCreativePlanSummary(db, projectId);
  return NextResponse.json(
    {
      projectId,
      planId: result.value.plan.planId,
      revision: result.value.revision,
      scenario: result.value.plan.scenario,
      reused: result.value.reused,
      summary: summaryResult.ok ? summaryResult.value : null,
    },
    { status: result.reused ? 200 : 201 },
  );
}
