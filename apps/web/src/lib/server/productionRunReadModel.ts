/**
 * 单条生产运行的读模型：把 run 行、事件日志与预算台账拼成一个 `RunView`。
 *
 * 数据通道：`production_runs` + `production_events` + `production_budget_events` → 本模块 →
 * `RunView`，供路由与对账/恢复流程读取。进度只来自这些持久化事实，不猜聊天文本或任务状态。
 * 纯读：不写库、无副作用，符合 GET 语义。
 * 隔离：本函数不按项目过滤，只按 `runId` 查；调用方要用 `view.projectId` 自行做项目隔离判断
 * （路由 `production-runs/[runId]` 就是这么做的）。带 `projectId` 的调用点不要漏这一步。
 * 预算：金额聚合委托 `applyBudgetEvents`，本模块只保证事件按时间与插入序排列。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：注释里不得出现
 * 表写入的调用形态。
 */
import type { MarkArtLandDb } from "@markartland/db";
import { productionBudgetEvents, productionEvents, productionRuns } from "@markartland/db";
import { type BudgetEvent, type RunView, applyBudgetEvents } from "@markartland/shared";
import { and, eq, sql } from "drizzle-orm";
import { type DomainResult, domainFailure, domainSuccess } from "./dataObjects/contracts";

/**
 * 一条运行的读模型：聚合视图 + 事件摘要列表。
 */
export interface RunReadModel {
  view: RunView;
  /** 事件摘要（不含 payload），按 `seq` 升序；payload 只在组装视图时内部使用。 */
  events: Array<{ seq: number; type: string; createdAt: number }>;
}

/**
 * 读取并组装一条运行的视图。
 *
 * 失败：run 行不存在返回 `not_found`；其他情况都返回成功（空事件、空预算也能出视图）。
 * `null` 语义：`blockedReason` 为 null 表示当前没有阻断；`eventsCursor` 无事件时为 0。
 * 组装口径：已完成交付物取 `deliverable_completed` 事件里的 deliverableId，missing 是期望集减去它；
 * 待决策 id 是「请求过但没解决」的差集。
 */
export function readRunView(db: MarkArtLandDb, runId: string): DomainResult<RunReadModel> {
  const run = db.select().from(productionRuns).where(eq(productionRuns.id, runId)).get();
  if (!run) return domainFailure("not_found", "run not found");

  // 事件按 seq 升序读，视图里的决策判定与游标都依赖这个顺序。
  const events = db
    .select({
      seq: productionEvents.seq,
      type: productionEvents.type,
      payload: productionEvents.payload,
      createdAt: productionEvents.createdAt,
    })
    .from(productionEvents)
    .where(eq(productionEvents.runId, runId))
    .all()
    .sort((a, b) => a.seq - b.seq);

  // 决策差集：请求过但没解决就是待办；解决事件按 decisionId 记账，不关心顺序。
  const decisionRequested = new Map<string, string>();
  const decisionResolved = new Set<string>();
  for (const event of events) {
    const decisionId = (event.payload as { decisionId?: string }).decisionId;
    if (event.type === "decision_requested" && decisionId) {
      decisionRequested.set(decisionId, event.type);
    }
    if (event.type === "decision_resolved" && decisionId) {
      decisionResolved.add(decisionId);
    }
  }
  const pendingDecisions = [...decisionRequested.keys()].filter(
    (decisionId) => !decisionResolved.has(decisionId),
  );

  // 预算事件用 rowid 作为同毫秒内的稳定次序；SQLite 的 rowid 随插入递增。
  const budgetEvents = db
    .select({
      row: productionBudgetEvents,
      insertionOrder: sql<number>`rowid`,
    })
    .from(productionBudgetEvents)
    .where(and(eq(productionBudgetEvents.runId, runId)))
    .all();

  const budgetView = applyBudgetEvents(
    budgetEvents
      .sort((a, b) => a.row.createdAt - b.row.createdAt || a.insertionOrder - b.insertionOrder)
      // amountUnknown 为真时给 "unknown" 哨兵，不能当 0 参与聚合（金额未知 ≠ 免费）。
      .map(
        ({ row: event }): BudgetEvent => ({
          eventKey: event.eventKey,
          runId: event.runId,
          operationKey: event.operationKey,
          attempt: event.attempt,
          type: event.type as BudgetEvent["type"],
          currency: event.currency,
          amount: event.amountUnknown ? "unknown" : (event.amountMinor ?? 0),
          quoteVersion: event.quoteVersion,
          sourceId: event.sourceId,
          reversalOf: event.reversalOf,
          createdAtMs: event.createdAt,
        }),
      ),
  );

  // deliverable_completed 事件的 payload.deliverableId 是唯一完成凭据；
  // 事件载荷可能不是字符串，过滤掉。
  const completedIds = new Set(
    events
      .filter((event) => event.type === "deliverable_completed")
      .map((event) => (event.payload as { deliverableId?: unknown }).deliverableId)
      .filter((id): id is string => typeof id === "string"),
  );
  // 视图字段基本镜像 run 行；completed/missing 与 eventsCursor 由上面的事件推导得出。
  const view: RunView = {
    runId: run.id,
    projectId: run.projectId,
    scenario: run.scenario as RunView["scenario"],
    status: run.status as RunView["status"],
    revision: run.revision,
    planRef: { planId: run.planId, revision: run.planRevision },
    executionMode: run.executionMode as RunView["executionMode"],
    expectedDeliverables: run.expectedDeliverables,
    completedDeliverables: run.expectedDeliverables.filter((id) => completedIds.has(id)),
    missingDeliverables: run.expectedDeliverables.filter((id) => !completedIds.has(id)),
    pendingDecisions,
    budgetView,
    blockedReason: run.blockedReason,
    eventsCursor: events.at(-1)?.seq ?? 0,
    createdAtMs: run.createdAt,
    updatedAtMs: run.updatedAt,
  };

  return domainSuccess({
    view,
    events: events.map((event) => ({
      seq: event.seq,
      type: event.type,
      createdAt: event.createdAt,
    })),
  });
}
