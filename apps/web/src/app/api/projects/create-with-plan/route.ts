/**
 * 「建项目 + 建初始计划」一步完成的入口，首页的会话式创建走这里。
 *
 * 数据通道：首页创建表单 → 本模块（校验 + 幂等键）→ `creationCommands.createProjectWithPlan`
 * （一个事务里建项目与首版计划）→ 返回项目 id 与计划版本。
 * 幂等：以 `requestId` 为键；重放同一 requestId 返回原项目与原计划（`reused: true`，HTTP 200）。
 * 边界：只建项目与初始计划，不建任务；后续生成由计划页触发。
 */
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { createProjectWithPlan } from "@/lib/server/creationCommands";
import { createOperationContext } from "@/lib/server/dataObjects/contracts";
import { RequestBodyError, readJsonBody } from "@/lib/server/requestSecurity";
import { PlanScenarioSchema } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

/** 请求体上限，单位 bytes；32 KB 是本路由的约定值，没有外部来源。 */
const MAX_BODY_BYTES = 32 * 1024;
const Body = z
  .object({
    scenario: PlanScenarioSchema,
    /** 一句话简介，同时作为项目简介；空行与首尾空白先 trim。 */
    brief: z.string().trim().min(1).max(20_000),
    /** 项目名；省略时由命令层从简介首行截取。 */
    title: z.string().trim().min(1).max(200).optional(),
    /** 内容语言标签（如 `zh-CN`），影响生成文案的语种。 */
    contentLocale: z.string().trim().min(2).max(32).optional(),
    /** 幂等键，由客户端生成；同一键必须对应同一 scenario + brief。 */
    requestId: z.string().trim().min(1).max(200),
  })
  .strict();

/** 领域失败 → HTTP：`not_found` 404，`already_exists`/`version_conflict` 409，其余 400。 */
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

/**
 * 建一个项目并写入首版创作计划。
 *
 * 鉴权与隔离：`currentUserId`；项目归属当前用户，未登录 401 `unauthorized`。
 * 输入：body 为 `Body`（本文件内定义，不导出，`.strict()` 拒绝多余字段）；请求体超过
 * `MAX_BODY_BYTES` 时按 `readJsonBody` 抛出的 `RequestBodyError` 原样回其 code 与状态。
 * 输出：201 `{ projectId, projectName, planId, revision, scenario, reused: false }`；
 * 命中同一 `requestId` 的重放返回 200 且 `reused: true`。
 * 错误：401 `unauthorized`；400 `invalid_input`（附 `fields`）或其它领域错误；409 `version_conflict`
 * （同一 `requestId` 换了 scenario 或 brief）；404 `not_found`（重放时项目行已消失）。
 * 副作用：一个事务内插入项目行与首版计划（计划存在项目级工作区里），失败则都不落库。
 */
export async function POST(request: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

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
  const result = createProjectWithPlan(
    db,
    createOperationContext({
      actor: "user",
      source: "api",
      operationId: `create-project-plan-${crypto.randomUUID()}`,
    }),
    { userId, ...parsed.data },
  );
  if (!result.ok) return failure(result);
  return NextResponse.json(
    {
      projectId: result.value.projectId,
      projectName: result.value.projectName,
      planId: result.value.plan.planId,
      revision: result.value.revision,
      scenario: result.value.plan.scenario,
      reused: result.value.reused,
    },
    { status: result.value.reused ? 200 : 201 },
  );
}
