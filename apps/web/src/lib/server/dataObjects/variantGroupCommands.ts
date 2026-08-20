import {
  type MarkArtLandDb,
  deliveryGateResults,
  deliveryGateRuns,
  deliveryVariantGroups,
  deliveryVariantMembers,
} from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { and, desc, eq, inArray } from "drizzle-orm";
import { auditOwner } from "../audit/auditOwner";
import {
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";

const DELIVERY_DIMENSIONS = new Set(["aspect", "aspect_ratio", "locale", "language"]);

type VariantGroupDb = Pick<MarkArtLandDb, "select" | "insert" | "update">;
type TransactionalVariantGroupDb = VariantGroupDb & {
  transaction<T>(callback: (tx: VariantGroupDb) => T): T;
};

export interface VariantMemberInput {
  id?: string;
  candidateKind: string;
  candidateId: string;
  axisValue: string;
  aspectRatio: string;
  locale: string;
  sourceMemberId?: string | null;
  batchId?: string | null;
  clipId?: string | null;
  taskId?: string | null;
  gateRunId?: string | null;
  tags?: Record<string, unknown>;
  outcome?: Record<string, unknown> | null;
}

export interface CreateVariantGroupInput {
  id?: string;
  groupKey: string;
  targetKind: string;
  targetId: string;
  axis: string;
  baseline: VariantMemberInput;
}

export interface PromoteVariantMemberInput {
  reviewer: string;
  reason: string;
}

export interface DeliveryVariantComparison {
  group: typeof deliveryVariantGroups.$inferSelect;
  members: Array<
    typeof deliveryVariantMembers.$inferSelect & {
      gateStatus: string | null;
      gateChecks: Array<typeof deliveryGateResults.$inferSelect>;
      isBaseline: boolean;
      isWinner: boolean;
    }
  >;
}

function projectIdFrom(context: OperationContext): string | null {
  return context.projectId?.trim() || null;
}

function required(value: string | null | undefined): string | null {
  const normalized = value?.trim();
  return normalized || null;
}

function isDeliveryDimension(axis: string): boolean {
  return DELIVERY_DIMENSIONS.has(axis.trim().toLowerCase());
}

function traceWrite(context: OperationContext, action: string, groupId: string): void {
  auditOwner.event("state_write", {
    aggregate: "delivery_variant_groups",
    action,
    groupId,
    projectId: context.projectId ?? null,
    actor: context.actor,
    source: context.source,
    operationId: context.operationId,
  });
}

function withTransaction<T>(db: VariantGroupDb, callback: (tx: VariantGroupDb) => T): T {
  if ("transaction" in db && typeof db.transaction === "function") {
    return (db as TransactionalVariantGroupDb).transaction(callback);
  }
  return callback(db);
}

function memberInputError(input: VariantMemberInput): string | null {
  if (!required(input.candidateKind)) return "candidateKind is required";
  if (!required(input.candidateId)) return "candidateId is required";
  if (!required(input.axisValue)) return "axisValue is required";
  if (!required(input.aspectRatio)) return "aspectRatio is required";
  if (!required(input.locale)) return "locale is required";
  return null;
}

function memberValues(
  input: VariantMemberInput,
  projectId: string,
  groupId: string,
  baselineMemberId: string | null,
  timestamp: number,
  extra: { supersedesMemberId: string | null } = {
    supersedesMemberId: null,
  },
) {
  return {
    id: input.id ?? newId("dvm"),
    projectId,
    groupId,
    candidateKind: input.candidateKind.trim(),
    candidateId: input.candidateId.trim(),
    axisValue: input.axisValue.trim(),
    aspectRatio: input.aspectRatio.trim(),
    locale: input.locale.trim(),
    baselineMemberId,
    sourceMemberId: required(input.sourceMemberId),
    supersedesMemberId: extra.supersedesMemberId,
    batchId: required(input.batchId),
    clipId: required(input.clipId),
    taskId: required(input.taskId),
    gateRunId: required(input.gateRunId),
    tags: input.tags ?? {},
    outcome: input.outcome ?? null,
    status: "active",
    createdAt: timestamp,
    updatedAt: timestamp,
  } satisfies typeof deliveryVariantMembers.$inferInsert;
}

function groupFor(
  db: VariantGroupDb,
  projectId: string,
  groupId: string,
): typeof deliveryVariantGroups.$inferSelect | undefined {
  return db
    .select()
    .from(deliveryVariantGroups)
    .where(
      and(eq(deliveryVariantGroups.projectId, projectId), eq(deliveryVariantGroups.id, groupId)),
    )
    .get();
}

function memberFor(
  db: VariantGroupDb,
  projectId: string,
  groupId: string,
  memberId: string,
): typeof deliveryVariantMembers.$inferSelect | undefined {
  return db
    .select()
    .from(deliveryVariantMembers)
    .where(
      and(
        eq(deliveryVariantMembers.projectId, projectId),
        eq(deliveryVariantMembers.groupId, groupId),
        eq(deliveryVariantMembers.id, memberId),
      ),
    )
    .get();
}

function validGateReference(
  db: VariantGroupDb,
  projectId: string,
  input: VariantMemberInput,
): boolean {
  const gateRunId = required(input.gateRunId);
  if (!gateRunId) return true;
  return Boolean(
    db
      .select({ id: deliveryGateRuns.id })
      .from(deliveryGateRuns)
      .where(
        and(
          eq(deliveryGateRuns.projectId, projectId),
          eq(deliveryGateRuns.id, gateRunId),
          eq(deliveryGateRuns.candidateKind, input.candidateKind.trim()),
          eq(deliveryGateRuns.candidateId, input.candidateId.trim()),
        ),
      )
      .get(),
  );
}

/** Creates the durable baseline for a one-axis experiment group. */
export function createVariantGroup(
  db: VariantGroupDb,
  context: OperationContext,
  input: CreateVariantGroupInput,
): DomainResult<{
  group: typeof deliveryVariantGroups.$inferSelect;
  baseline: typeof deliveryVariantMembers.$inferSelect;
}> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const groupKey = required(input.groupKey);
  const targetKind = required(input.targetKind);
  const targetId = required(input.targetId);
  const axis = required(input.axis);
  if (!groupKey || !targetKind || !targetId || !axis)
    return domainFailure("invalid_input", "groupKey, targetKind, targetId, and axis are required");
  if (isDeliveryDimension(axis))
    return domainFailure(
      "invalid_input",
      "aspect and locale are delivery dimensions, not experiment axes",
    );
  const baselineError = memberInputError(input.baseline);
  if (baselineError) return domainFailure("invalid_input", baselineError);
  if (!validGateReference(db, projectId, input.baseline))
    return domainFailure(
      "invalid_relation",
      "Delivery gate does not belong to the baseline candidate",
    );

  const existing = db
    .select({ id: deliveryVariantGroups.id })
    .from(deliveryVariantGroups)
    .where(
      and(
        eq(deliveryVariantGroups.projectId, projectId),
        eq(deliveryVariantGroups.groupKey, groupKey),
      ),
    )
    .get();
  if (existing) return domainFailure("already_exists", "Variant group key already exists");

  const groupId = input.id ?? newId("dvg");
  const timestamp = now();
  const baseline = memberValues(input.baseline, projectId, groupId, null, timestamp);
  const group = {
    id: groupId,
    projectId,
    groupKey,
    targetKind,
    targetId,
    axis,
    baselineMemberId: baseline.id,
    winnerMemberId: null,
    winnerReviewer: null,
    winnerReason: null,
    winnerAt: null,
    status: "active",
    createdAt: timestamp,
    updatedAt: timestamp,
  } satisfies typeof deliveryVariantGroups.$inferInsert;

  withTransaction(db, (tx) => {
    tx.insert(deliveryVariantGroups).values(group).run();
    tx.insert(deliveryVariantMembers).values(baseline).run();
  });
  traceWrite(context, "create", groupId);
  return domainSuccess({ group, baseline });
}

/** Adds a candidate that differs from the group's baseline only on the named experiment axis. */
export function addVariantMember(
  db: VariantGroupDb,
  context: OperationContext,
  groupId: string,
  input: VariantMemberInput,
): DomainResult<typeof deliveryVariantMembers.$inferSelect> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const normalizedGroupId = required(groupId);
  if (!normalizedGroupId) return domainFailure("invalid_input", "groupId is required");
  const inputError = memberInputError(input);
  if (inputError) return domainFailure("invalid_input", inputError);
  const group = groupFor(db, projectId, normalizedGroupId);
  if (!group || !group.baselineMemberId)
    return domainFailure("not_found", "Variant group not found");
  if (group.status !== "active")
    return domainFailure("invalid_transition", "Variant group is not active");

  const baseline = memberFor(db, projectId, normalizedGroupId, group.baselineMemberId);
  if (!baseline) return domainFailure("operation_failed", "Variant group baseline is missing");
  if (baseline.axisValue === input.axisValue.trim())
    return domainFailure(
      "invalid_input",
      "Variant member must differ from the baseline on the group axis",
    );
  if (!validGateReference(db, projectId, input))
    return domainFailure("invalid_relation", "Delivery gate does not belong to this candidate");

  const exists = db
    .select({ id: deliveryVariantMembers.id })
    .from(deliveryVariantMembers)
    .where(
      and(
        eq(deliveryVariantMembers.groupId, normalizedGroupId),
        eq(deliveryVariantMembers.candidateKind, input.candidateKind.trim()),
        eq(deliveryVariantMembers.candidateId, input.candidateId.trim()),
      ),
    )
    .get();
  if (exists) return domainFailure("already_exists", "Candidate is already a member of this group");

  const timestamp = now();
  const member = memberValues(input, projectId, normalizedGroupId, baseline.id, timestamp);
  withTransaction(db, (tx) => {
    tx.insert(deliveryVariantMembers).values(member).run();
    tx.update(deliveryVariantGroups)
      .set({ updatedAt: timestamp })
      .where(eq(deliveryVariantGroups.id, normalizedGroupId))
      .run();
  });
  traceWrite(context, "add_member", normalizedGroupId);
  return domainSuccess(member);
}

/** Replaces a non-baseline member while preserving the group's original baseline and other members. */
export function regenerateVariantMember(
  db: VariantGroupDb,
  context: OperationContext,
  groupId: string,
  memberId: string,
  input: VariantMemberInput,
): DomainResult<typeof deliveryVariantMembers.$inferSelect> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const normalizedGroupId = required(groupId);
  const normalizedMemberId = required(memberId);
  if (!normalizedGroupId || !normalizedMemberId)
    return domainFailure("invalid_input", "groupId and memberId are required");
  const inputError = memberInputError(input);
  if (inputError) return domainFailure("invalid_input", inputError);
  const group = groupFor(db, projectId, normalizedGroupId);
  if (!group || !group.baselineMemberId)
    return domainFailure("not_found", "Variant group not found");
  if (group.status !== "active")
    return domainFailure("invalid_transition", "Variant group is not active");
  if (group.baselineMemberId === normalizedMemberId)
    return domainFailure("invalid_transition", "Baseline members cannot be superseded");
  const current = memberFor(db, projectId, normalizedGroupId, normalizedMemberId);
  if (!current) return domainFailure("not_found", "Variant member not found");
  if (current.status !== "active")
    return domainFailure("invalid_transition", "Only active members can be regenerated");

  const baseline = memberFor(db, projectId, normalizedGroupId, group.baselineMemberId);
  if (!baseline) return domainFailure("operation_failed", "Variant group baseline is missing");
  if (baseline.axisValue === input.axisValue.trim())
    return domainFailure(
      "invalid_input",
      "Regenerated member must differ from the baseline on the group axis",
    );
  if (!validGateReference(db, projectId, input))
    return domainFailure("invalid_relation", "Delivery gate does not belong to this candidate");

  const candidate = db
    .select({ id: deliveryVariantMembers.id })
    .from(deliveryVariantMembers)
    .where(
      and(
        eq(deliveryVariantMembers.groupId, normalizedGroupId),
        eq(deliveryVariantMembers.candidateKind, input.candidateKind.trim()),
        eq(deliveryVariantMembers.candidateId, input.candidateId.trim()),
      ),
    )
    .get();
  if (candidate)
    return domainFailure("already_exists", "Candidate is already a member of this group");

  const timestamp = now();
  const member = memberValues(input, projectId, normalizedGroupId, baseline.id, timestamp, {
    supersedesMemberId: current.id,
  });
  withTransaction(db, (tx) => {
    tx.insert(deliveryVariantMembers).values(member).run();
    tx.update(deliveryVariantMembers)
      .set({ status: "superseded", updatedAt: timestamp })
      .where(eq(deliveryVariantMembers.id, current.id))
      .run();
    tx.update(deliveryVariantGroups)
      .set({ updatedAt: timestamp })
      .where(eq(deliveryVariantGroups.id, normalizedGroupId))
      .run();
  });
  traceWrite(context, "regenerate_member", normalizedGroupId);
  return domainSuccess(member);
}

/** Returns the side-by-side delivery read model without manufacturing a ranking for incomplete outcomes. */
export function readVariantComparison(
  db: VariantGroupDb,
  context: OperationContext,
  groupId: string,
): DomainResult<DeliveryVariantComparison> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const normalizedGroupId = required(groupId);
  if (!normalizedGroupId) return domainFailure("invalid_input", "groupId is required");
  const group = groupFor(db, projectId, normalizedGroupId);
  if (!group) return domainFailure("not_found", "Variant group not found");
  const members = db
    .select()
    .from(deliveryVariantMembers)
    .where(
      and(
        eq(deliveryVariantMembers.projectId, projectId),
        eq(deliveryVariantMembers.groupId, normalizedGroupId),
      ),
    )
    .orderBy(desc(deliveryVariantMembers.createdAt))
    .all();
  const gateIds = [
    ...new Set(members.flatMap((member) => (member.gateRunId ? [member.gateRunId] : []))),
  ];
  const gates =
    gateIds.length === 0
      ? []
      : db
          .select({ id: deliveryGateRuns.id, status: deliveryGateRuns.status })
          .from(deliveryGateRuns)
          .where(
            and(eq(deliveryGateRuns.projectId, projectId), inArray(deliveryGateRuns.id, gateIds)),
          )
          .all();
  const gateStatusById = new Map(gates.map((gate) => [gate.id, gate.status]));
  const gateChecks =
    gateIds.length === 0
      ? []
      : db
          .select()
          .from(deliveryGateResults)
          .where(
            and(
              eq(deliveryGateResults.projectId, projectId),
              inArray(deliveryGateResults.gateRunId, gateIds),
            ),
          )
          .orderBy(desc(deliveryGateResults.createdAt))
          .all();
  const gateChecksById = new Map<string, Array<typeof deliveryGateResults.$inferSelect>>();
  for (const gateCheck of gateChecks) {
    const checks = gateChecksById.get(gateCheck.gateRunId) ?? [];
    checks.push(gateCheck);
    gateChecksById.set(gateCheck.gateRunId, checks);
  }
  return domainSuccess({
    group,
    members: members.map((member) => ({
      ...member,
      gateStatus: member.gateRunId ? (gateStatusById.get(member.gateRunId) ?? null) : null,
      gateChecks: member.gateRunId ? (gateChecksById.get(member.gateRunId) ?? []) : [],
      isBaseline: member.id === group.baselineMemberId,
      isWinner: member.id === group.winnerMemberId,
    })),
  });
}

/** Lists groups for a project so an adapter can delegate member detail to readVariantComparison. */
export function listDeliveryVariantGroups(
  db: VariantGroupDb,
  context: OperationContext,
): DomainResult<Array<typeof deliveryVariantGroups.$inferSelect>> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  return domainSuccess(
    db
      .select()
      .from(deliveryVariantGroups)
      .where(eq(deliveryVariantGroups.projectId, projectId))
      .orderBy(desc(deliveryVariantGroups.updatedAt), desc(deliveryVariantGroups.id))
      .all(),
  );
}

/** Promotes only an explicitly passing active member and retains the human decision evidence. */
export function promoteVariantMember(
  db: VariantGroupDb,
  context: OperationContext,
  groupId: string,
  memberId: string,
  input: PromoteVariantMemberInput,
): DomainResult<typeof deliveryVariantGroups.$inferSelect> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const normalizedGroupId = required(groupId);
  const normalizedMemberId = required(memberId);
  const reviewer = required(input.reviewer);
  const reason = required(input.reason);
  if (!normalizedGroupId || !normalizedMemberId || !reviewer || !reason)
    return domainFailure("invalid_input", "groupId, memberId, reviewer, and reason are required");
  const group = groupFor(db, projectId, normalizedGroupId);
  if (!group) return domainFailure("not_found", "Variant group not found");
  const member = memberFor(db, projectId, normalizedGroupId, normalizedMemberId);
  if (!member) return domainFailure("not_found", "Variant member not found");
  if (member.status !== "active")
    return domainFailure("invalid_transition", "Only active members can be promoted");
  if (!member.gateRunId)
    return domainFailure(
      "invalid_transition",
      "A passing delivery gate is required before promotion",
    );
  const gate = db
    .select({ status: deliveryGateRuns.status })
    .from(deliveryGateRuns)
    .where(
      and(
        eq(deliveryGateRuns.projectId, projectId),
        eq(deliveryGateRuns.id, member.gateRunId),
        eq(deliveryGateRuns.candidateKind, member.candidateKind),
        eq(deliveryGateRuns.candidateId, member.candidateId),
      ),
    )
    .get();
  if (gate?.status !== "pass")
    return domainFailure("invalid_transition", "Only a delivery gate pass can be promoted");

  const timestamp = now();
  db.update(deliveryVariantGroups)
    .set({
      winnerMemberId: member.id,
      winnerReviewer: reviewer,
      winnerReason: reason,
      winnerAt: timestamp,
      status: "promoted",
      updatedAt: timestamp,
    })
    .where(
      and(eq(deliveryVariantGroups.projectId, projectId), eq(deliveryVariantGroups.id, group.id)),
    )
    .run();
  const updated = groupFor(db, projectId, group.id);
  if (!updated)
    return domainFailure("operation_failed", "Variant group disappeared after promotion");
  traceWrite(context, "promote_member", group.id);
  return domainSuccess(updated);
}
