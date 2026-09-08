import { createHash } from "node:crypto";
import { type MarkArtLandDb, scriptWorkspaces, versionSnapshots } from "@markartland/db";
import {
  type CreativePlan,
  CreativePlanSchema,
  type PlanPatch,
  type PlanScenario,
  planPatchAffectedIds,
  validateCreativePlan,
  validatePlanPatch,
} from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import {
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";
import { saveScriptWorkspace } from "./documentCommands";

/**
 * D-01 — versioned creative plan commands (contracts.md CP).
 *
 * The plan lives inside the existing `clip_plan` script workspace's
 * `structured` JSON under a strict format/schema envelope; history stays in
 * `version_snapshots` via the normal workspace save path. Commands use the
 * shared OperationContext conventions: requestId+bodyHash idempotency, CAS on
 * the workspace version, and no read path that mutates state.
 */

export const PLAN_WORKSPACE_KIND = "clip_plan";
export const PLAN_ENVELOPE_FORMAT = "creative_plan_v1" as const;
export const PLAN_ENVELOPE_SCHEMA_VERSION = 1 as const;

export interface PlanEnvelope {
  format: typeof PLAN_ENVELOPE_FORMAT;
  schemaVersion: typeof PLAN_ENVELOPE_SCHEMA_VERSION;
  /** equals plan.revision */
  revision: number;
  scenario: PlanScenario;
  requestId: string;
  /** Optional C batch lineage; one save still commits atomically. */
  batchId?: string;
  bodyHash: string;
  /** Idempotency proof for requests that produced earlier revisions. */
  requestHistory?: Record<string, string>;
  /** version_snapshots ids that back committed revisions (never rewritten). */
  snapshotRefs: string[];
  plan: CreativePlan;
}

export interface SaveCreativePlanInput {
  plan: CreativePlan;
  requestId: string;
  batchId?: string;
  requestBodyHash?: string;
  snapshotRefs?: string[];
}

function planBodyHash(plan: CreativePlan): string {
  return createHash("sha256").update(JSON.stringify(plan)).digest("hex");
}

function parseEnvelope(structured: Record<string, unknown>): PlanEnvelope | null {
  if (structured.format !== PLAN_ENVELOPE_FORMAT) return null;
  if (structured.schemaVersion !== PLAN_ENVELOPE_SCHEMA_VERSION) return null;
  const planResult = validateCreativePlan(structured.plan);
  if (!planResult.ok) return null;
  const envelope = structured as unknown as PlanEnvelope;
  if (typeof envelope.requestId !== "string" || typeof envelope.bodyHash !== "string") {
    return null;
  }
  if (
    envelope.revision !== planResult.value.revision ||
    envelope.scenario !== planResult.value.scenario ||
    envelope.bodyHash !== planBodyHash(planResult.value) ||
    !Array.isArray(envelope.snapshotRefs) ||
    envelope.snapshotRefs.some((ref) => typeof ref !== "string")
  ) {
    return null;
  }
  return { ...envelope, plan: planResult.value };
}

function currentWorkspace(db: MarkArtLandDb, projectId: string) {
  return db
    .select()
    .from(scriptWorkspaces)
    .where(
      and(
        eq(scriptWorkspaces.projectId, projectId),
        eq(scriptWorkspaces.kind, PLAN_WORKSPACE_KIND),
      ),
    )
    .get();
}

function projectMismatch(
  context: OperationContext,
  plan: CreativePlan,
): DomainResult<never> | null {
  const projectId = context.projectId?.trim();
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  if (plan.projectId !== projectId) {
    return domainFailure("invalid_input", "plan projectId does not match the operation context", {
      retryable: false,
      details: { planProjectId: plan.projectId, contextProjectId: projectId },
    });
  }
  return null;
}

function validatedPlan(input: { plan: unknown; requestId: string }): DomainResult<CreativePlan> {
  if (!input.requestId.trim()) {
    return domainFailure("invalid_input", "requestId is required");
  }
  const result = validateCreativePlan(input.plan);
  if (!result.ok) {
    return domainFailure("invalid_input", "creative plan failed schema validation", {
      retryable: false,
      details: result.details,
    });
  }
  return { ok: true, value: result.value, changes: [] };
}

/** Commit a full plan candidate (initial creation or full re-save). */
export function saveCreativePlan(
  db: MarkArtLandDb,
  context: OperationContext,
  input: SaveCreativePlanInput,
): DomainResult<{ plan: CreativePlan; workspaceId: string; revision: number }> {
  const planResult = validatedPlan({ plan: input.plan, requestId: input.requestId });
  if (!planResult.ok) return planResult;
  const plan = planResult.value;
  const mismatch = projectMismatch(context, plan);
  if (mismatch) return mismatch;

  const bodyHash = planBodyHash(plan);
  const current = currentWorkspace(db, plan.projectId);
  const currentEnvelope = current ? parseEnvelope(current.structured) : null;
  const requestProof = input.requestBodyHash ?? bodyHash;
  const historicalProof = currentEnvelope?.requestHistory?.[input.requestId];
  if (historicalProof !== undefined) {
    if (!currentEnvelope) {
      return domainFailure(
        "operation_failed",
        "Workspace does not contain a valid creative plan envelope",
      );
    }
    if (historicalProof !== requestProof) {
      return domainFailure(
        "version_conflict",
        "same requestId was already committed with different content",
        { retryable: false, details: { requestId: input.requestId } },
      );
    }
    return domainSuccess(
      {
        plan: currentEnvelope.plan,
        workspaceId: current?.id ?? "",
        revision: currentEnvelope.revision,
      },
      [],
      { version: current?.version, reused: true },
    );
  }
  if (current) {
    const existing = currentEnvelope;
    if (existing && existing.requestId === input.requestId) {
      if (existing.bodyHash === bodyHash) {
        return domainSuccess(
          { plan: existing.plan, workspaceId: current.id, revision: existing.revision },
          [],
          { version: current.version, reused: true },
        );
      }
      return domainFailure(
        "version_conflict",
        "same requestId was already committed with different plan content",
        { retryable: false, details: { requestId: input.requestId } },
      );
    }
  }

  const envelope: PlanEnvelope = {
    format: PLAN_ENVELOPE_FORMAT,
    schemaVersion: PLAN_ENVELOPE_SCHEMA_VERSION,
    revision: plan.revision,
    scenario: plan.scenario,
    requestId: input.requestId,
    ...(input.batchId?.trim() ? { batchId: input.batchId.trim() } : {}),
    bodyHash,
    requestHistory: {
      ...(parseEnvelope(current?.structured ?? {})?.requestHistory ?? {}),
      [input.requestId]: input.requestBodyHash ?? bodyHash,
    },
    snapshotRefs: input.snapshotRefs ?? [],
    plan,
  };
  const saved = saveScriptWorkspace(db, context, {
    kind: PLAN_WORKSPACE_KIND,
    // documentCommands only creates a version snapshot for non-empty content.
    // Keep a small stable marker here so every plan update preserves the prior
    // immutable envelope, including the first patch after initial creation.
    content: PLAN_ENVELOPE_FORMAT,
    structured: envelope as unknown as Record<string, unknown>,
    note: `creative plan r${plan.revision}`,
  });
  if (!saved.ok) return saved;
  return domainSuccess(
    { plan, workspaceId: saved.value.id, revision: plan.revision },
    saved.changes,
    { version: saved.version },
  );
}

export interface CreativePlanReadModel {
  workspaceId: string;
  version: number;
  revision: number;
  scenario: PlanScenario;
  requestId: string;
  requestHistory?: Record<string, string>;
  snapshotRefs: string[];
  plan: CreativePlan;
}

/** Read-only: parse + validate the persisted plan; never mutates state. */
export function readCreativePlan(
  db: MarkArtLandDb,
  projectId: string,
): DomainResult<CreativePlanReadModel> {
  if (!projectId.trim()) return domainFailure("invalid_input", "projectId is required");
  const current = currentWorkspace(db, projectId);
  if (!current) return domainFailure("not_found", "No creative plan saved for this project");
  const envelope = parseEnvelope(current.structured);
  if (!envelope) {
    return domainFailure("not_found", "Workspace does not hold a creative_plan_v1 envelope");
  }
  return domainSuccess({
    workspaceId: current.id,
    version: current.version,
    revision: envelope.revision,
    scenario: envelope.scenario,
    requestId: envelope.requestId,
    requestHistory: envelope.requestHistory,
    snapshotRefs: envelope.snapshotRefs,
    plan: envelope.plan,
  });
}

/**
 * Read an immutable creative-plan revision.  Reconciliation and workers must
 * use the revision frozen into a run; reading the current workspace here can
 * silently mix a later plan with an older run.  The current envelope is used
 * when it matches, otherwise the workspace's version snapshots are searched.
 */
export function readCreativePlanRevision(
  db: MarkArtLandDb,
  projectId: string,
  input: { planId: string; revision: number },
): DomainResult<CreativePlanReadModel> {
  if (!projectId.trim()) return domainFailure("invalid_input", "projectId is required");
  if (!input.planId.trim() || !Number.isInteger(input.revision) || input.revision < 0) {
    return domainFailure("invalid_input", "planId and a non-negative revision are required");
  }
  const current = currentWorkspace(db, projectId);
  if (!current) return domainFailure("not_found", "No creative plan saved for this project");

  const currentEnvelope = parseEnvelope(current.structured);
  if (
    currentEnvelope &&
    currentEnvelope.plan.planId === input.planId &&
    currentEnvelope.plan.revision === input.revision
  ) {
    return domainSuccess({
      workspaceId: current.id,
      version: current.version,
      revision: currentEnvelope.revision,
      scenario: currentEnvelope.scenario,
      requestId: currentEnvelope.requestId,
      requestHistory: currentEnvelope.requestHistory,
      snapshotRefs: currentEnvelope.snapshotRefs,
      plan: currentEnvelope.plan,
    });
  }

  const snapshots = db
    .select()
    .from(versionSnapshots)
    .where(
      and(
        eq(versionSnapshots.projectId, projectId),
        eq(versionSnapshots.objectKind, `workspace:${PLAN_WORKSPACE_KIND}`),
        eq(versionSnapshots.objectId, current.id),
      ),
    )
    .all();
  for (const row of snapshots) {
    try {
      const historical = JSON.parse(row.snapshot) as { structured?: Record<string, unknown> };
      if (!historical.structured) continue;
      const envelope = parseEnvelope(historical.structured);
      if (
        envelope &&
        envelope.plan.planId === input.planId &&
        envelope.plan.revision === input.revision
      ) {
        return domainSuccess({
          workspaceId: current.id,
          version: row.version,
          revision: envelope.revision,
          scenario: envelope.scenario,
          requestId: envelope.requestId,
          requestHistory: envelope.requestHistory,
          snapshotRefs: envelope.snapshotRefs,
          plan: envelope.plan,
        });
      }
    } catch {
      // Ignore unrelated/corrupt historical rows and continue searching.  A
      // requested revision is returned only after a complete envelope parse.
    }
  }
  return domainFailure("not_found", "Requested creative plan revision was not found", {
    retryable: false,
    details: { planId: input.planId, revision: input.revision },
  });
}

export interface PreviewPlanPatchInput {
  patch: PlanPatch;
}

export interface PlanPatchPreview {
  currentRevision: number;
  baseRevision: number;
  stale: boolean;
  affectedIds: ReturnType<typeof planPatchAffectedIds>;
  costImplications: { regenerationGroups: number; removedDeliverables: number };
  approvalRequired: boolean;
}

/** Pure preview over the current plan — computes impact without mutating. */
export function previewPlanPatch(
  db: MarkArtLandDb,
  projectId: string,
  input: PreviewPlanPatchInput,
): DomainResult<PlanPatchPreview> {
  const read = readCreativePlan(db, projectId);
  if (!read.ok) return read;
  const patchResult = validatePlanPatch(input.patch);
  if (!patchResult.ok) {
    return domainFailure("invalid_input", "plan patch failed schema validation", {
      retryable: false,
      details: patchResult.details,
    });
  }
  const patch = patchResult.value;
  if (patch.planId !== read.value.plan.planId) {
    return domainFailure("invalid_input", "patch targets a different planId", {
      retryable: false,
      details: { patchPlanId: patch.planId, planId: read.value.plan.planId },
    });
  }
  const affectedIds = planPatchAffectedIds(patch);
  const removedDeliverables = patch.ops
    .filter((op) => op.op === "remove_deliverables")
    .reduce((sum, op) => sum + op.ids.length, 0);
  return domainSuccess({
    currentRevision: read.value.revision,
    baseRevision: patch.baseRevision,
    stale: patch.baseRevision !== read.value.revision,
    affectedIds,
    costImplications: {
      regenerationGroups: affectedIds.groups.length,
      removedDeliverables,
    },
    approvalRequired:
      patch.ops.some((op) => op.op === "set_brief" || op.op === "set_story") ||
      removedDeliverables > 0,
  });
}

// ---------------------------------------------------------------------------
// Pure patch application
// ---------------------------------------------------------------------------

/**
 * Apply typed block ops to a plan and bump the revision. Pure; the caller
 * validates the result with validateCreativePlan before persisting.
 */
export function applyPlanPatchOps(plan: CreativePlan, patch: PlanPatch): CreativePlan {
  const next: CreativePlan = structuredClone(plan);
  for (const op of patch.ops) {
    switch (op.op) {
      case "set_brief":
        next.brief = structuredClone(op.brief);
        break;
      case "set_story":
        next.story = structuredClone(op.story) as CreativePlan["story"];
        break;
      case "upsert_facts": {
        const byId = new Map(next.facts.map((fact) => [fact.id, fact]));
        for (const fact of op.facts) byId.set(fact.id, structuredClone(fact));
        next.facts = [...byId.values()];
        break;
      }
      case "remove_facts":
        next.facts = next.facts.filter((fact) => !op.ids.includes(fact.id));
        break;
      case "upsert_anchors": {
        const byId = new Map(next.anchors.map((anchor) => [anchor.id, anchor]));
        for (const anchor of op.anchors) byId.set(anchor.id, structuredClone(anchor));
        next.anchors = [...byId.values()];
        break;
      }
      case "remove_anchors":
        next.anchors = next.anchors.filter((anchor) => !op.ids.includes(anchor.id));
        break;
      case "upsert_shots": {
        const byId = new Map(next.shots.map((shot) => [shot.id, shot]));
        for (const shot of op.shots) byId.set(shot.id, structuredClone(shot));
        next.shots = [...byId.values()];
        break;
      }
      case "remove_shots":
        next.shots = next.shots.filter((shot) => !op.ids.includes(shot.id));
        break;
      case "upsert_groups": {
        const byId = new Map(next.groups.map((group) => [group.id, group]));
        for (const group of op.groups) byId.set(group.id, structuredClone(group));
        next.groups = [...byId.values()];
        break;
      }
      case "remove_groups":
        next.groups = next.groups.filter((group) => !op.ids.includes(group.id));
        break;
      case "upsert_deliverables": {
        const byId = new Map(next.deliverables.map((d) => [d.id, d]));
        for (const deliverable of op.deliverables) {
          byId.set(deliverable.id, structuredClone(deliverable));
        }
        next.deliverables = [...byId.values()];
        break;
      }
      case "remove_deliverables":
        next.deliverables = next.deliverables.filter(
          (deliverable) => !op.ids.includes(deliverable.id),
        );
        break;
    }
  }
  next.revision = plan.revision + 1;
  return next;
}

export interface CommitPlanPatchInput {
  patch: PlanPatch;
  requestId: string;
}

/** CAS-commit a validated patch: stale base revisions never apply. */
export function commitPlanPatch(
  db: MarkArtLandDb,
  context: OperationContext,
  input: CommitPlanPatchInput,
): DomainResult<{ plan: CreativePlan; workspaceId: string; revision: number }> {
  if (!input.requestId.trim()) {
    return domainFailure("invalid_input", "requestId is required");
  }
  const patchResult = validatePlanPatch(input.patch);
  if (!patchResult.ok) {
    return domainFailure("invalid_input", "plan patch failed schema validation", {
      retryable: false,
      details: patchResult.details,
    });
  }
  const patch = patchResult.value;
  const patchHash = createHash("sha256").update(JSON.stringify(patch)).digest("hex");
  const read = readCreativePlan(db, context.projectId ?? "");
  if (!read.ok) return read;
  // Replay is checked against the request proof before any stale-base logic.
  // The proof survives later revisions, so an old request is idempotent while
  // same-key/different-content remains a conflict.
  const historicalHash = read.value.requestHistory?.[input.requestId];
  if (historicalHash !== undefined) {
    if (historicalHash !== patchHash) {
      return domainFailure(
        "version_conflict",
        "same requestId was already committed with different patch content",
        { retryable: false, details: { requestId: input.requestId } },
      );
    }
    return domainSuccess(
      {
        plan: read.value.plan,
        workspaceId: read.value.workspaceId,
        revision: read.value.revision,
      },
      [],
      { version: read.value.version, reused: true },
    );
  }
  if (patch.planId !== read.value.plan.planId) {
    return domainFailure("invalid_input", "patch targets a different planId");
  }
  if (patch.baseRevision !== read.value.revision) {
    return domainFailure("version_conflict", "patch was prepared against a stale plan revision", {
      retryable: true,
      details: { baseRevision: patch.baseRevision, currentRevision: read.value.revision },
    });
  }

  const candidate = applyPlanPatchOps(read.value.plan, patch);
  const check = validateCreativePlan(candidate);
  if (!check.ok) {
    return domainFailure("invalid_input", "patched plan failed validation", {
      retryable: false,
      details: check.details,
    });
  }

  return saveCreativePlan(db, context, {
    plan: candidate,
    requestId: input.requestId,
    requestBodyHash: patchHash,
    snapshotRefs: read.value.snapshotRefs,
  });
}
