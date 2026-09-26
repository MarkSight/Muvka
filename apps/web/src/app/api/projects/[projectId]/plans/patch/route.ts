/**
 * 创作计划补丁入口：同一路由按 `mode` 提供「先看影响面」和「真正提交」两种用法。
 *
 * 数据通道：计划页 → 本路由 → `creativePlanCommands` 的 `previewPlanPatch` / `commitPlanPatch`；
 * 计划正文与版本快照都由该 owner 落库，本层不写表。
 * 不变量：`commit` 必须带 `requestId`，它是重放判重的键；`preview` 不带也能跑。
 * 鉴权与隔离：`requireProject`，命令层再按 `projectId` 取当前工作区。
 */
import { serverContext } from "@/lib/server/context";
import { readCreativePlanSummary } from "@/lib/server/creativePlanReadModel";
import { createOperationContext } from "@/lib/server/dataObjects/contracts";
import {
  commitPlanPatch,
  previewPlanPatch,
  readCreativePlan,
} from "@/lib/server/dataObjects/creativePlanCommands";
import { requireProject } from "@/lib/server/guard";
import { RequestBodyError, readJsonBody } from "@/lib/server/requestSecurity";
import { PlanPatchSchema } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

/** 补丁体上限 64 KiB：比其余变更路由的默认值大，因为一次补丁可以带多个块操作。 */
const MAX_BODY_BYTES = 64 * 1024;
type Params = { params: Promise<{ projectId: string }> };
const Body = z
  .object({
    mode: z.enum(["preview", "commit"]),
    patch: PlanPatchSchema,
    /** 幂等键，`commit` 模式必填；`preview` 不需要。 */
    requestId: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

/** 领域错误码到响应：只有 `not_found` 和 `version_conflict` 有专属状态，其余都按 400 处理。 */
function failure(error: { code: string; message: string; retryable?: boolean; details?: unknown }) {
  const status = error.code === "not_found" ? 404 : error.code === "version_conflict" ? 409 : 400;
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

/**
 * 预览或提交一个计划补丁。
 *
 * 鉴权与隔离：`requireProject`；`previewPlanPatch`/`commitPlanPatch` 都按 `projectId` 读当前工作区。
 * 输入：body 为上方 `Body`，`patch` 用 `packages/shared` 的 `PlanPatchSchema`；body 上限 64 KiB。
 * 输出：`preview` 模式 `{preview}`（影响面与费用影响，`stale` 表示补丁基线已过期）；`commit` 模式
 * `{planId, revision, reused, summary, plan}`，`reused` 为 true 表示命中了同 `requestId` 的既有提交，
 * `summary`/`plan` 读不到时为 `null`（提交本身已成功）。
 * 错误：404 `not_found`；409 `version_conflict`（重放同 requestId 但内容不同，或补丁基线过期）；
 * 400 `invalid_input`（body 非法、`commit` 缺 `requestId`）；body 读取失败时原样透传
 * `RequestBodyError` 的 code 与状态（400 `invalid_content_type` / `invalid_json`，413 `payload_too_large`）。
 * 副作用：`preview` 不写任何东西；`commit` 落一版新计划并留下上一版快照。
 * 幂等：同 `requestId` 且补丁内容一致时不再应用，返回既有修订并标 `reused`。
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
  const parsed = Body.safeParse(raw);
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  if (parsed.data.mode === "preview") {
    const result = previewPlanPatch(db, projectId, { patch: parsed.data.patch });
    return result.ok ? NextResponse.json({ preview: result.value }) : failure(result);
  }
  if (!parsed.data.requestId) {
    return NextResponse.json(
      { error: "invalid_input", message: "requestId is required" },
      { status: 400 },
    );
  }

  const result = commitPlanPatch(
    db,
    createOperationContext({
      projectId,
      actor: "user",
      source: "api",
      operationId: `commit-plan-patch-${crypto.randomUUID()}`,
    }),
    { patch: parsed.data.patch, requestId: parsed.data.requestId },
  );
  if (!result.ok) return failure(result);
  const summary = readCreativePlanSummary(db, projectId);
  const current = readCreativePlan(db, projectId);
  return NextResponse.json({
    planId: result.value.plan.planId,
    revision: result.value.revision,
    reused: result.reused ?? false,
    summary: summary.ok ? summary.value : null,
    plan: current.ok ? current.value.plan : result.value.plan,
  });
}
