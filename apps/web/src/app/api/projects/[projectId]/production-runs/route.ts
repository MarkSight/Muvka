/**
 * 生产运行集合入口：分页列出、创建一条新运行。
 *
 * 数据通道：运行面板 → 本路由 → `productionRunCommands.startProductionRun`（运行行与 `run_started`
 * 事件的唯一写者）→ reconciler 按事件推进。
 * 边界：本层不展开运行，单条的视图与事件走 `[runId]` 子路由。
 * 鉴权与隔离：`requireProject`；列表查询强制带 `projectId`，创建的上下文项目与 body 里的项目不符时
 * owner 返回 `invalid_input`。
 */
import { serverContext } from "@/lib/server/context";
import { type DomainFailure, createOperationContext } from "@/lib/server/dataObjects/contracts";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { startProductionRun } from "@/lib/server/dataObjects/productionRunCommands";
import { requireProject } from "@/lib/server/guard";
import { RequestBodyError, readJsonBody } from "@/lib/server/requestSecurity";
import { type MarkArtLandDb, productionRuns } from "@markartland/db";
import { StartProductionRunInputSchema } from "@markartland/shared";
import { and, desc, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

const MAX_BODY_BYTES = 32 * 1024;

type Params = { params: Promise<{ projectId: string }> };

/** 列表查询参数；`limit` 上限 100，偏移上限 10000，超出按 400 拒绝而不是截断。 */
const ListQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    offset: z.coerce.number().int().min(0).max(10000).default(0),
  })
  .strict();

/** body 结构不对时的 400；带得动 zod 详情时附 `fields`，不给调用方看内部形状时只回 code。 */
function invalidInput(parsed?: { error: { flatten: () => Record<string, unknown> } }) {
  return NextResponse.json(
    parsed
      ? { error: "invalid_input", fields: parsed.error.flatten() }
      : { error: "invalid_input" },
    { status: 400 },
  );
}

/** 把领域失败翻成响应；状态码由 {@link domainErrorStatus} 决定。 */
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

/** 每次创建请求一个新 operationId，让运行事件能追溯到具体这一次请求。 */
function operationContext(projectId: string) {
  return createOperationContext({
    projectId,
    actor: "user",
    source: "api",
    operationId: `production-runs-${crypto.randomUUID()}`,
  });
}

/**
 * 分页列出本项目的运行，最新的在前。
 *
 * 输入：query 为上方 `ListQuery`，参数是字符串，用 `z.coerce` 转成数字后再校验范围。
 * 输出：`{runs}`，每行是投影后的字段；时间戳改名为 `createdAtMs` / `updatedAtMs`，单位毫秒。
 * 错误：404 `not_found`；400 `invalid_input`（`limit`/`offset` 越界或带未知参数，附 `fields`）。
 * 副作用：无。
 */
export async function GET(request: Request, context: Params) {
  const { projectId } = await context.params;
  const project = await requireProject(projectId);
  if (!project) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const raw = Object.fromEntries(new URL(request.url).searchParams.entries());
  const parsed = ListQuery.safeParse(raw);
  if (!parsed.success) return invalidInput(parsed);

  const { db } = serverContext();
  const rows = db
    .select({
      id: productionRuns.id,
      projectId: productionRuns.projectId,
      scenario: productionRuns.scenario,
      planId: productionRuns.planId,
      planRevision: productionRuns.planRevision,
      status: productionRuns.status,
      executionMode: productionRuns.executionMode,
      expectedDeliverables: productionRuns.expectedDeliverables,
      revision: productionRuns.revision,
      requestId: productionRuns.requestId,
      blockedReason: productionRuns.blockedReason,
      createdAt: productionRuns.createdAt,
      updatedAt: productionRuns.updatedAt,
    })
    .from(productionRuns)
    .where(eq(productionRuns.projectId, projectId))
    .orderBy(desc(productionRuns.createdAt))
    .limit(parsed.data.limit)
    .offset(parsed.data.offset)
    .all();

  return NextResponse.json({
    runs: rows.map((row) => ({
      id: row.id,
      projectId: row.projectId,
      scenario: row.scenario,
      planId: row.planId,
      planRevision: row.planRevision,
      status: row.status,
      executionMode: row.executionMode,
      expectedDeliverables: row.expectedDeliverables,
      revision: row.revision,
      requestId: row.requestId,
      blockedReason: row.blockedReason,
      createdAtMs: row.createdAt,
      updatedAtMs: row.updatedAt,
    })),
  });
}

/**
 * 创建一条生产运行。
 *
 * 鉴权与隔离：`requireProject`；`startProductionRun` 再比对上下文项目与命令里的 `projectId`。
 * 输入：body 为内联 schema（planId、requestId、expectedRevision、deliverableIds、executionMode），
 * 命令层用 `packages/shared` 的 `StartProductionRunInputSchema` 再验一次；上限 32 KiB。
 * 输出：201 加 `{run, reused}`；`run` 只回运行行的投影，时间戳为 `createdAtMs` / `updatedAtMs`。
 * 错误：404 `not_found`；409 `version_conflict`（`expectedRevision` 与当前计划不符，`retryable: true`，
 * 客户端应先重读计划再重提）；400 `invalid_input`；body 读取失败透传 code 与状态。
 * 副作用：插入运行行并追加 `run_started` 事件；不直接建任务，后续调度由 reconciler 按事件驱动。
 * 幂等：按 `requestId` 加请求正文哈希去重，命中时返回既有运行并标 `reused`（状态码仍是 201）。
 */
export async function POST(request: Request, context: Params) {
  const { projectId } = await context.params;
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

  // 校验 body 形状；命令层还会用共享 schema 再验一次。
  const bodyParsed = z
    .object({
      planId: z.string().min(1).max(128),
      requestId: z.string().min(1).max(200),
      expectedRevision: z.number().int().nonnegative().default(0),
      deliverableIds: z.array(z.string().min(1).max(128)).min(1).max(500),
      executionMode: z.enum(["auto", "preview", "interactive"]).default("auto"),
    })
    .strict()
    .safeParse(raw);

  if (!bodyParsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: bodyParsed.error.flatten() },
      { status: 400 },
    );
  }

  const { db } = serverContext();
  const ownerContext = operationContext(projectId);

  const startInput = {
    projectId,
    planRef: {
      planId: bodyParsed.data.planId,
      revision: bodyParsed.data.expectedRevision,
    },
    deliverableIds: bodyParsed.data.deliverableIds,
    executionMode: bodyParsed.data.executionMode,
    requestId: bodyParsed.data.requestId,
    expectedRevision: bodyParsed.data.expectedRevision,
    actor: "user",
  };

  const result = startProductionRun(db, ownerContext, startInput);

  if (!result.ok) {
    if (result.code === "version_conflict") {
      return NextResponse.json(
        {
          error: "version_conflict",
          message: "stale plan revision; expected revision does not match current plan",
          retryable: true,
        },
        { status: 409 },
      );
    }
    return domainFailureResponse(result);
  }

  return NextResponse.json(
    {
      run: {
        id: result.value.run.id,
        projectId: result.value.run.projectId,
        status: result.value.run.status,
        planId: result.value.run.planId,
        planRevision: result.value.run.planRevision,
        revision: result.value.run.revision,
        requestId: result.value.run.requestId,
        createdAtMs: result.value.run.createdAt,
        updatedAtMs: result.value.run.updatedAt,
      },
      reused: result.reused ?? false,
    },
    { status: 201 },
  );
}
