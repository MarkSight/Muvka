import type { MarkArtLandDb } from "@markartland/db";
import { productionBudgetEvents, productionEvents, productionRuns } from "@markartland/db";
import { applyBudgetEvents, type BudgetEvent, type RunView } from "@markartland/shared";
import { and, eq, sql } from "drizzle-orm";
import { type DomainResult, domainFailure, domainSuccess } from "./dataObjects/contracts";

/**
 * E-01 — read model for one production run. Strictly read-only (GET has no
 * side effects): the view is a pure projection of run row + event log +
 * budget ledger. Progress never comes from chat text or task state guesses.
 */

export interface RunReadModel {
  view: RunView;
  events: Array<{ seq: number; type: string; createdAt: number }>;
}

export function readRunView(db: MarkArtLandDb, runId: string): DomainResult<RunReadModel> {
  const run = db.select().from(productionRuns).where(eq(productionRuns.id, runId)).get();
  if (!run) return domainFailure("not_found", "run not found");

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

  const completedIds = new Set(
    events
      .filter((event) => event.type === "deliverable_completed")
      .map((event) => (event.payload as { deliverableId?: unknown }).deliverableId)
      .filter((id): id is string => typeof id === "string"),
  );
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
