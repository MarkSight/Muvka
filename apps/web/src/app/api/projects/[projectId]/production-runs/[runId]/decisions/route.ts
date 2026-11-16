/**
 * 生产运行的决策资源：列出待决项、回答一条待决项。
 *
 * 数据通道：运行面板 → 本路由 → `productionDecisions`（决策投影与 `decision_requested` /
 * `decision_resolved` 事件的唯一写者）；运行状态由这些事件驱动，不在这里推进。
 * 边界：本层不判决策内容是否合法，只做归属、身份与输入形状的校验。
 * 不变量：决策是事件日志上的投影，只追加不修改；已回答过的决策不会因为重复请求被改写。
 * 鉴权与隔离：`requireProject`；GET 额外比对运行行归属，POST 还要求回答者身份等于当前登录用户。
 */
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import {
  type DomainFailure,
  type OperationContext,
  createOperationContext,
} from "@/lib/server/dataObjects/contracts";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { requireProject } from "@/lib/server/guard";
import {
  readProductionDecision,
  requestProductionDecision,
  resolveRunDecision,
} from "@/lib/server/productionDecisions";
import { RequestBodyError, readJsonBody } from "@/lib/server/requestSecurity";
import { type MuvkaDb, productionEvents, productionRuns } from "@muvka/db";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

const MAX_BODY_BYTES = 32 * 1024;
type Params = { params: Promise<{ projectId: string; runId: string }> };

/**
 * 回答决策的请求体。
 *
 * `displayedSnapshotHash` 是用户看到的那一版数据的指纹：与提问时不一致说明页面已过期，
 * owner 会拒绝，避免拿旧上下文拍板。`answeredBy` 必须等于当前登录用户。
 */
const ResolveDecisionBody = z
  .object({
    decisionId: z.string().min(1).max(128),
    resolution: z.enum(["approved", "revised", "cancelled"]),
    payload: z.record(z.string(), z.unknown()).prefault({}),
    answeredBy: z.string().min(1).max(200),
    displayedSnapshotHash: z.string().min(1).max(256),
  })
  .strict();

/** 结构不对时的固定 400 构造器；目前各 handler 都直接内联返回，这个函数没有调用点。 */
function invalidInput() {
  return NextResponse.json({ error: "invalid_input" }, { status: 400 });
}

/** 403 构造器；目前身份不符的分支直接内联返回，这个函数没有调用点。 */
function unauthorized() {
  return NextResponse.json({ error: "unauthorized" }, { status: 403 });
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

/** 取当前登录用户 id；未登录直接返回 401 响应，调用方用 {@link isResponse} 区分两种返回。 */
async function requireActorId(): Promise<string | NextResponse> {
  const actorId = await currentUserId();
  return actorId ?? NextResponse.json({ error: "unauthorized" }, { status: 401 });
}

/** 区分「拿到用户 id」与「拿到错误响应」；`NextResponse` 继承自 `Response`。 */
function isResponse(value: unknown): value is NextResponse {
  return value instanceof Response;
}

/** 每次决策请求一个新 operationId，同时充当解决决策时的幂等键前缀。 */
function operationContext(projectId: string) {
  return createOperationContext({
    projectId,
    actor: "user",
    source: "api",
    operationId: `run-decisions-${crypto.randomUUID()}`,
  });
}

/**
 * 列出该运行的待决决策。
 *
 * 鉴权与隔离：`requireProject`，然后按 `id` 查运行行并比对 `projectId`——运行不属于本项目按 404 处理。
 * 输出：`{decisions}`；只含「请求过但没解决」的项，已解决的不会出现。最终顺序是事件请求顺序。
 * 错误：404 `not_found`（项目不可见、运行不存在或跨项目）。
 * 副作用：无；投影失败的单条决策会被跳过，坏事件只让列表少一条，不会让整个请求失败。
 */
export async function GET(_request: Request, context: Params) {
  const { projectId, runId } = await context.params;
  const project = await requireProject(projectId);
  if (!project) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const { db } = serverContext();

  // 先按 id 查运行行，再比对归属；两种失败都回同一个 404。
  const run = db.select().from(productionRuns).where(eq(productionRuns.id, runId)).get();

  if (!run || run.projectId !== projectId) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  // 事件按 seq 升序读，Map 的插入顺序就是提问顺序。
  const events = db
    .select()
    .from(productionEvents)
    .where(eq(productionEvents.runId, runId))
    .all()
    .sort((a, b) => a.seq - b.seq);

  const requested = new Map<string, typeof productionEvents.$inferSelect>();
  const resolved = new Set<string>();

  for (const event of events) {
    const payload = event.payload as { decisionId?: string };
    const decisionId = payload.decisionId;
    if (!decisionId) continue;

    if (event.type === "decision_requested") {
      requested.set(decisionId, event);
    }
    if (event.type === "decision_resolved") {
      resolved.add(decisionId);
    }
  }

  // 只回「请求过、但没解决」的差集。
  const pendingDecisionIds = [...requested.keys()].filter((id) => !resolved.has(id));
  const decisions = pendingDecisionIds
    .map((id) => {
      const projection = readProductionDecision(
        db,
        { projectId, actor: "user", source: "api", operationId: "read" },
        runId,
        id,
      );
      if (!projection.ok) return null;
      return projection.value.decision;
    })
    .filter(Boolean);

  return NextResponse.json({ decisions });
}

/**
 * 回答一条待决决策，追加 `decision_resolved` 事件。
 *
 * 鉴权与隔离：`requireProject`；未登录 401；body 里的 `answeredBy` 必须等于当前登录用户，否则 403
 * `invalid_transition`——这条挡的是模型或客户端假冒用户拍板。运行归属由 `resolveRunDecision` 按
 * `projectId` 复查。
 * 输入：body 为上方 `ResolveDecisionBody`；`displayedSnapshotHash` 必须是页面展示那一版的指纹。
 * 输出：`{decision, reused}`；`reused` 为 true 表示同幂等键同正文的重放，本次没有追加新事件。
 * 错误：401 `unauthorized`；403 `invalid_transition`（身份不符）；404 `not_found`；409 `version_conflict`
 * （快照 hash 过期，或决策已被解析过）；400 `invalid_input`；500 `operation_failed`。
 * 副作用：只追加事件行；事件的 payload 进运行视图，运行状态由 reconcile 依据事件推进，本层不直接改运行。
 * 幂等：键为 `${operationId}:decision:${decisionId}`，同键同正文复用原事件，同键不同正文返回
 * `version_conflict`。
 */
export async function POST(request: Request, context: Params) {
  const { projectId, runId } = await context.params;
  const project = await requireProject(projectId);
  if (!project) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const actorId = await requireActorId();
  if (isResponse(actorId)) return actorId;

  let raw: unknown;
  try {
    raw = await readJsonBody(request, MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyError) {
      return NextResponse.json({ error: error.code }, { status: error.status });
    }
    throw error;
  }

  const parsed = ResolveDecisionBody.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }

  // 挡假冒：回答者身份必须与当前登录用户一致，不能让请求体自己声明是谁。
  if (parsed.data.answeredBy !== actorId) {
    return NextResponse.json(
      {
        error: "invalid_transition",
        message: "decision answer identity does not match the authenticated user",
      },
      { status: 403 },
    );
  }

  const { db } = serverContext();
  const ownerContext = operationContext(projectId);

  const resolveInput = {
    runId,
    decisionId: parsed.data.decisionId,
    displayedSnapshotHash: parsed.data.displayedSnapshotHash,
    answer: {
      resolution: parsed.data.resolution,
      payload: parsed.data.payload,
      answeredBy: parsed.data.answeredBy,
      answeredAtMs: Date.now(),
    },
  };

  const result = resolveRunDecision(db, ownerContext, resolveInput, actorId);

  if (!result.ok) {
    return domainFailureResponse(result);
  }

  return NextResponse.json({
    decision: result.value.decision,
    reused: result.reused ?? false,
  });
}
