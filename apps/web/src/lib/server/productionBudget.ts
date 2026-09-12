import {
  type DbTransaction,
  type MarkArtLandDb,
  productionBudgetEvents,
  productionRuns,
} from "@markartland/db";
import {
  type BudgetAmount,
  type BudgetEvent,
  type BudgetView,
  applyBudgetEvents,
  checkBudgetHardCap,
} from "@markartland/shared";
import { now } from "@markartland/shared";
import { and, eq, sql } from "drizzle-orm";
import {
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./dataObjects/contracts";
import { appendProductionBudgetEvent } from "./dataObjects/productionRunCommands";

/**
 * E-02 — append-only production budget vouchers.
 *
 * The usage table remains an observation log. This module is the only writer
 * for the run budget ledger: authorization, reservation, settlement and
 * release are immutable vouchers, and corrections point at the voucher they
 * reverse. A repeated eventKey is a replay only when its complete body is the
 * same; a different body is an invariant violation and is never overwritten.
 */

export interface BudgetCommandBase {
  runId: string;
  eventKey: string;
  operationKey?: string | null;
  attempt?: number | null;
  currency: string;
  amount: BudgetAmount;
  quoteVersion?: string | null;
  sourceId?: string | null;
  hardCapMinor?: number | null;
  requestId?: string | null;
}

export interface AuthorizeBudgetInput extends BudgetCommandBase {
  operationKey?: null;
  attempt?: null;
}

export interface ReserveBudgetInput extends BudgetCommandBase {
  operationKey: string;
  attempt: number;
}

export interface SettleBudgetInput extends BudgetCommandBase {
  operationKey: string;
  attempt: number;
}

export interface ReleaseBudgetInput extends BudgetCommandBase {
  operationKey: string;
  attempt: number;
}

export interface ReverseBudgetInput {
  runId: string;
  eventKey: string;
  reversalOf: string;
  requestId?: string | null;
}

export interface BudgetCommandResult {
  event: BudgetEvent;
  view: BudgetView;
  reused?: boolean;
}

function validText(value: string | null | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function eventToContract(row: typeof productionBudgetEvents.$inferSelect): BudgetEvent {
  return {
    eventKey: row.eventKey,
    runId: row.runId,
    operationKey: row.operationKey,
    attempt: row.attempt,
    type: row.type as BudgetEvent["type"],
    currency: row.currency,
    amount: row.amountUnknown ? "unknown" : (row.amountMinor ?? 0),
    quoteVersion: row.quoteVersion,
    sourceId: row.sourceId,
    reversalOf: row.reversalOf,
    createdAtMs: row.createdAt,
  };
}

function ownedRun(db: MarkArtLandDb | DbTransaction, context: OperationContext, runId: string) {
  const projectId = context.projectId?.trim();
  if (!projectId)
    return { error: domainFailure("invalid_input", "projectId is required") } as const;
  const run = db
    .select()
    .from(productionRuns)
    .where(and(eq(productionRuns.id, runId), eq(productionRuns.projectId, projectId)))
    .get();
  if (!run) return { error: domainFailure("not_found", "run not found") } as const;
  return { run } as const;
}

function readEvents(db: MarkArtLandDb | DbTransaction, runId: string): BudgetEvent[] {
  // `created_at` is millisecond precision and event ids are random.  Sorting
  // by those two fields lets two same-millisecond vouchers change accounting
  // order after a restart.  SQLite's rowid is the durable insertion sequence
  // for this ordinary rowid table, so use it only as the tie breaker; the
  // shared fold remains the one and only accounting algorithm.
  return db
    .select({
      row: productionBudgetEvents,
      insertionOrder: sql<number>`rowid`,
    })
    .from(productionBudgetEvents)
    .where(eq(productionBudgetEvents.runId, runId))
    .all()
    .sort((a, b) => a.row.createdAt - b.row.createdAt || a.insertionOrder - b.insertionOrder)
    .map(({ row }) => eventToContract(row));
}

function bodyMatches(
  row: typeof productionBudgetEvents.$inferSelect,
  input: {
    runId: string;
    operationKey?: string | null;
    attempt?: number | null;
    type: BudgetEvent["type"];
    currency: string;
    amount: BudgetAmount;
    quoteVersion?: string | null;
    sourceId?: string | null;
    reversalOf?: string | null;
  },
): boolean {
  return (
    row.runId === input.runId &&
    row.operationKey === (input.operationKey ?? null) &&
    row.attempt === (input.attempt ?? null) &&
    row.type === input.type &&
    row.currency === input.currency.trim().toUpperCase() &&
    (row.amountUnknown ? "unknown" : (row.amountMinor ?? 0)) === input.amount &&
    row.quoteVersion === (input.quoteVersion ?? null) &&
    row.sourceId === (input.sourceId ?? null) &&
    row.reversalOf === (input.reversalOf ?? null)
  );
}

function validateBase(
  input: BudgetCommandBase,
  type: BudgetEvent["type"],
): DomainResult<BudgetCommandBase> {
  if (!validText(input.runId) || !validText(input.eventKey) || !validText(input.currency)) {
    return domainFailure("invalid_input", "runId, eventKey and currency are required");
  }
  if (!Number.isInteger(input.amount) && input.amount !== "unknown") {
    return domainFailure("invalid_input", "amount must be a non-negative integer or unknown");
  }
  if (typeof input.amount === "number" && input.amount < 0) {
    return domainFailure("invalid_input", "amount must be non-negative");
  }
  if (
    input.hardCapMinor !== undefined &&
    input.hardCapMinor !== null &&
    (!Number.isInteger(input.hardCapMinor) || input.hardCapMinor < 0)
  ) {
    return domainFailure("invalid_input", "hardCapMinor must be a non-negative integer or null");
  }
  if (input.currency.trim().length < 3 || input.currency.trim().length > 8) {
    return domainFailure("invalid_input", "currency must be a 3–8 character code");
  }
  if (
    input.attempt !== undefined &&
    input.attempt !== null &&
    (!Number.isInteger(input.attempt) || input.attempt < 1)
  ) {
    return domainFailure("invalid_input", "attempt must be a positive integer");
  }
  if (type !== "authorization" && !validText(input.operationKey)) {
    return domainFailure("invalid_input", "operationKey is required for operation budget events");
  }
  return domainSuccess(input);
}

function budgetResult(
  db: MarkArtLandDb,
  runId: string,
  event: BudgetEvent,
  reused = false,
): DomainResult<BudgetCommandResult> {
  return domainSuccess({ event, view: applyBudgetEvents(readEvents(db, runId)), reused }, [], {
    reused,
  });
}

function appendBudgetEvent(
  db: MarkArtLandDb,
  context: OperationContext,
  type: BudgetEvent["type"],
  input: BudgetCommandBase,
): DomainResult<BudgetCommandResult> {
  const runCheck = ownedRun(db, context, input.runId);
  if (runCheck.error !== undefined) return runCheck.error;
  const valid = validateBase(input, type);
  if (!valid.ok) return valid;

  type CommitResult =
    | { event: BudgetEvent; reused: boolean }
    | { failure: ReturnType<typeof domainFailure> };
  // The fold and immutable insert share one SQLite transaction. Without this,
  // two distinct reservation keys could both pass the same authorization check
  // before either voucher became visible, overselling the persisted boundary.
  const committed = db.transaction((tx): CommitResult => {
    const txDb = tx;
    const existing = txDb
      .select()
      .from(productionBudgetEvents)
      .where(eq(productionBudgetEvents.eventKey, input.eventKey))
      .get();
    if (existing) {
      if (!bodyMatches(existing, { ...input, type })) {
        return {
          failure: domainFailure(
            "version_conflict",
            "eventKey already identifies different budget facts",
            {
              retryable: false,
              details: { eventKey: input.eventKey },
            },
          ),
        };
      }
      return { event: eventToContract(existing), reused: true };
    }

    const prior = readEvents(txDb, input.runId);
    const nextEvent: BudgetEvent = {
      eventKey: input.eventKey,
      runId: input.runId,
      operationKey: input.operationKey ?? null,
      attempt: input.attempt ?? null,
      type,
      currency: input.currency.trim().toUpperCase(),
      amount: input.amount,
      quoteVersion: input.quoteVersion ?? null,
      sourceId: input.sourceId ?? null,
      reversalOf: null,
      createdAtMs: now(),
    };
    const prospective = applyBudgetEvents([...prior, nextEvent]);
    const hasPersistentAuthorization = prior.some(
      (event) => event.type === "authorization" && event.reversalOf === null,
    );
    if (type === "reservation" && !hasPersistentAuthorization) {
      return {
        failure: domainFailure(
          "invalid_transition",
          "reservation requires a persisted budget authorization",
          {
            retryable: false,
            details: { reason: "authorization_required" },
          },
        ),
      };
    }
    // A caller may request a narrower cap, but can never enlarge the persisted
    // authorization. When omitted, the authorization itself is the boundary;
    // omission therefore cannot turn an unauthorized reservation into spend.
    const persistedCap = prospective.authorizationMinor;
    if (
      input.hardCapMinor !== undefined &&
      input.hardCapMinor !== null &&
      persistedCap !== null &&
      input.hardCapMinor > persistedCap
    ) {
      return {
        failure: domainFailure(
          "invalid_transition",
          "requested hard cap exceeds persisted authorization",
          {
            retryable: false,
            details: { hardCapMinor: input.hardCapMinor, authorizationMinor: persistedCap },
          },
        ),
      };
    }
    const effectiveHardCap = input.hardCapMinor ?? persistedCap;
    if (effectiveHardCap !== null) {
      const cap = checkBudgetHardCap({ view: prospective, hardCapMinor: effectiveHardCap });
      if (!cap.ok) {
        return {
          failure: domainFailure("invalid_transition", cap.message, {
            retryable: cap.recoverable,
            details: { reason: cap.code, ...(typeof cap.details === "object" ? cap.details : {}) },
          }),
        };
      }
    }
    if (
      type === "reservation" &&
      prospective.authorizationMinor !== null &&
      !prospective.hasUnknownAmount
    ) {
      const committedAmount = prospective.reservedMinor + prospective.actualMinor;
      if (committedAmount > prospective.authorizationMinor) {
        return {
          failure: domainFailure(
            "invalid_transition",
            "reservation exceeds the authorized budget",
            {
              retryable: false,
              details: {
                committed: committedAmount,
                authorizationMinor: prospective.authorizationMinor,
              },
            },
          ),
        };
      }
    }

    const inserted = appendProductionBudgetEvent(txDb, {
      projectId: runCheck.run.projectId,
      event: nextEvent,
    });
    const stored = txDb
      .select()
      .from(productionBudgetEvents)
      .where(eq(productionBudgetEvents.eventKey, nextEvent.eventKey))
      .get();
    if (!stored) {
      return { failure: domainFailure("operation_failed", "budget voucher was not persisted") };
    }
    if (!bodyMatches(stored, nextEvent)) {
      return {
        failure: domainFailure(
          "version_conflict",
          "eventKey was concurrently assigned different budget facts",
        ),
      };
    }
    return { event: eventToContract(stored), reused: !inserted };
  });
  if ("failure" in committed) return committed.failure;
  return budgetResult(db, input.runId, committed.event, committed.reused);
}

export function authorizeBudget(
  db: MarkArtLandDb,
  context: OperationContext,
  input: AuthorizeBudgetInput,
): DomainResult<BudgetCommandResult> {
  return appendBudgetEvent(db, context, "authorization", input);
}

export function reserveBudget(
  db: MarkArtLandDb,
  context: OperationContext,
  input: ReserveBudgetInput,
): DomainResult<BudgetCommandResult> {
  return appendBudgetEvent(db, context, "reservation", input);
}

export function settleBudget(
  db: MarkArtLandDb,
  context: OperationContext,
  input: SettleBudgetInput,
): DomainResult<BudgetCommandResult> {
  return appendBudgetEvent(db, context, "actual", input);
}

export function releaseBudget(
  db: MarkArtLandDb,
  context: OperationContext,
  input: ReleaseBudgetInput,
): DomainResult<BudgetCommandResult> {
  return appendBudgetEvent(db, context, "release", input);
}

/** Append a correction voucher with the exact original amount and identity. */
export function reverseBudget(
  db: MarkArtLandDb,
  context: OperationContext,
  input: ReverseBudgetInput,
): DomainResult<BudgetCommandResult> {
  const runCheck = ownedRun(db, context, input.runId);
  if (runCheck.error !== undefined) return runCheck.error;
  if (!validText(input.eventKey) || !validText(input.reversalOf)) {
    return domainFailure("invalid_input", "eventKey and reversalOf are required");
  }
  const original = db
    .select()
    .from(productionBudgetEvents)
    .where(
      and(
        eq(productionBudgetEvents.runId, input.runId),
        eq(productionBudgetEvents.eventKey, input.reversalOf),
      ),
    )
    .get();
  if (!original) return domainFailure("not_found", "budget voucher to reverse was not found");
  const existing = db
    .select()
    .from(productionBudgetEvents)
    .where(eq(productionBudgetEvents.eventKey, input.eventKey))
    .get();
  if (existing) {
    if (existing.reversalOf !== input.reversalOf || existing.type !== "correction") {
      return domainFailure(
        "version_conflict",
        "correction eventKey already identifies different facts",
      );
    }
    return budgetResult(db, input.runId, eventToContract(existing), true);
  }
  const event: BudgetEvent = {
    eventKey: input.eventKey,
    runId: input.runId,
    operationKey: original.operationKey,
    attempt: original.attempt,
    type: "correction",
    currency: original.currency,
    amount: original.amountUnknown ? "unknown" : (original.amountMinor ?? 0),
    quoteVersion: original.quoteVersion,
    sourceId: original.sourceId,
    reversalOf: original.eventKey,
    createdAtMs: now(),
  };
  const inserted = appendProductionBudgetEvent(db, { projectId: runCheck.run.projectId, event });
  const stored = db
    .select()
    .from(productionBudgetEvents)
    .where(eq(productionBudgetEvents.eventKey, event.eventKey))
    .get();
  if (!stored) return domainFailure("operation_failed", "budget correction was not persisted");
  return budgetResult(db, input.runId, eventToContract(stored), !inserted);
}

export function availableBudget(
  db: MarkArtLandDb,
  context: OperationContext,
  runId: string,
): DomainResult<{ view: BudgetView; availableMinor: number | null }> {
  const runCheck = ownedRun(db, context, runId);
  if (runCheck.error !== undefined) return runCheck.error;
  const view = applyBudgetEvents(readEvents(db, runId));
  const availableMinor =
    view.hasUnknownAmount || view.authorizationMinor === null
      ? null
      : Math.max(0, view.authorizationMinor - view.reservedMinor - view.actualMinor);
  return domainSuccess({ view, availableMinor });
}

export { applyBudgetEvents };
