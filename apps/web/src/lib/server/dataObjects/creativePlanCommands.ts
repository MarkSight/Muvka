/**
 * 版本化创作计划的持久化与命令口：全量提交、按修订号读取、补丁预览与 CAS 提交。
 *
 * 计划存在既有 `clip_plan` 脚本工作区的 `structured` JSON 里，外面套一层严格的
 * format/schema 信封；历史修订走工作区常规保存路径进入 `version_snapshots`。
 * 设计来源：`docs/backlogs/2026-09-06-unified-creation/contracts.md`（CP）。
 * 幂等与并发：命令用 `requestId` + bodyHash 判重，用工作区版本做 CAS；没有任何读路径会改状态。
 * 事务：保存走 `documentCommands.saveScriptWorkspace`，更新工作区行与写版本快照在同一个事务里，
 * 不会出现「快照写了、工作区没改」的半成品（首次建工作区行时还没有快照可写）。
 * 不变量：`requestHistory` 是跨修订的幂等证明，只追加不重写；`snapshotRefs` 指向的版本快照
 * 不可改写。被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描，
 * 注释里不得出现调用形态的表写入。
 */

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

/** 计划所在的工作区种类，与 `clip_plan` 工作区共用一行。 */
export const PLAN_WORKSPACE_KIND = "clip_plan";
/** 信封格式标识；不认识这个值的 `structured` 一律当作没有计划。 */
export const PLAN_ENVELOPE_FORMAT = "creative_plan_v1" as const;
/** 信封 schema 版本；改这个值会让已存信封全部读不出来（`parseEnvelope` 直接返回 null）。 */
export const PLAN_ENVELOPE_SCHEMA_VERSION = 1 as const;

/** 存在工作区 `structured` 里的计划信封；`plan` 之外的字段是提交与幂等所需的元数据。 */
export interface PlanEnvelope {
  format: typeof PLAN_ENVELOPE_FORMAT;
  schemaVersion: typeof PLAN_ENVELOPE_SCHEMA_VERSION;
  /** 与 `plan.revision` 相等；解析时会校验，不一致即判为无计划。 */
  revision: number;
  scenario: PlanScenario;
  /** 产生当前修订的请求 id。 */
  requestId: string;
  /** 可选的 C 批次血缘；一次保存仍然原子提交。 */
  batchId?: string;
  /** 当前修订的 `plan` 内容哈希，用于同 requestId 的内容比对。 */
  bodyHash: string;
  /** 历史请求的幂等证明：requestId → 内容哈希；只追加。 */
  requestHistory?: Record<string, string>;
  /** 支撑各已提交修订的 `version_snapshots` id；永不重写。 */
  snapshotRefs: string[];
  plan: CreativePlan;
}

/** {@link saveCreativePlan} 的入参。 */
export interface SaveCreativePlanInput {
  plan: CreativePlan;
  requestId: string;
  /** 可选的批次血缘，写进信封但不参与幂等。 */
  batchId?: string;
  /** 调用方自己的内容证明；缺省用 plan 的哈希，用于同 requestId 换内容的冲突判定。 */
  requestBodyHash?: string;
  /** 已知的版本快照 id 列表；提交时原样带进新信封。 */
  snapshotRefs?: string[];
}

/** plan 的规范化内容哈希（`JSON.stringify` 后 sha256）；字段顺序变化会产生不同哈希。 */
function planBodyHash(plan: CreativePlan): string {
  return createHash("sha256").update(JSON.stringify(plan)).digest("hex");
}

/**
 * 把工作区 `structured` 解析成计划信封；任何一处对不上都返回 null，调用方按「没有计划」处理。
 *
 * 这里做的是完整性校验而不是尽力解析：format/schemaVersion 必须是当前版本，`plan` 必须能过
 * `validateCreativePlan`，且信封的 revision、scenario、bodyHash 都要与 plan 自洽，
 * `snapshotRefs` 必须是字符串数组。宁可判为无计划，也不让半旧的数据流进生成流程。
 */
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

/** 取该项目唯一的 `clip_plan` 工作区行；项目隔离边界就在这个 `projectId` 条件上。 */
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

/**
 * 校验 plan 自带的 projectId 与操作上下文一致，返回失败或 null（通过）。
 * 计划里的 `projectId` 是载荷自带字段，不能信；它与上下文不符时整单拒绝。
 */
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

/** 校验 `requestId` 非空且 `plan` 过 schema；失败时 `details` 带 schema 的具体问题。 */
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

/**
 * 提交一份完整计划（初次创建或整份重存）。
 *
 * 幂等判定顺序：先看信封的 `requestHistory` 里有没有这个 requestId——有且内容证明一致就原样
 * 返回既有修订；不一致返回 `version_conflict`。再看当前信封的 requestId 是否相同且内容一致，
 * 同样返回 `reused: true`。
 * 副作用：写 `clip_plan` 工作区并把上一版计划留在版本快照里；同时写入的 `content` 是固定标记
 * 而非空串，这样每次保存都会留下不可变的旧信封。
 */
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
    // `documentCommands` 只对非空 content 建版本快照，所以这里放一个固定标记：
    // 每次计划更新都能把上一版的不可变信封留住，包括初次创建之后的第一次补丁提交。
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

/** 计划的读模型：当前修订的计划内容加它所在工作区的版本与快照引用。 */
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

/**
 * 读当前计划：解析并校验持久化的信封，只读、不改状态。
 * 工作区不存在或信封不合法（含 schema 版本不符）都返回 `not_found`，
 * 调用方看到的就是「这个项目还没有可用的计划」。
 */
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
 * 读某个不可变的计划修订。
 *
 * 对账与 worker 必须用它取运行当时冻结的修订：直接读当前工作区会把更新的计划和更早的
 * 运行混在一起。当前信封匹配时直接用；否则在该工作区的版本快照里逐个找。快照按
 * `projectId` + `objectKind = workspace:clip_plan` + `objectId` 过滤，项目边界仍然成立。
 * 找不到返回 `not_found`，`details` 带请求的 planId 与 revision。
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
      // 快照里可能混着与本计划无关或损坏的行：解析失败就跳过继续找，
      // 只有完整解析出信封、且 planId 与 revision 都对上才返回。
    }
  }
  return domainFailure("not_found", "Requested creative plan revision was not found", {
    retryable: false,
    details: { planId: input.planId, revision: input.revision },
  });
}

/** {@link previewPlanPatch} 的入参。 */
export interface PreviewPlanPatchInput {
  patch: PlanPatch;
}

/** 补丁影响面预览；只算不改，供 UI 在确认前展示代价。 */
export interface PlanPatchPreview {
  currentRevision: number;
  /** 补丁声明基于的修订；与当前不一致时 `stale` 为 true，提交会被 CAS 拒绝。 */
  baseRevision: number;
  stale: boolean;
  affectedIds: ReturnType<typeof planPatchAffectedIds>;
  /** `regenerationGroups` 与 `removedDeliverables` 都是条数，用于估算重做量与费用影响。 */
  costImplications: { regenerationGroups: number; removedDeliverables: number };
  /** 改了 brief/story 或删了交付物时为 true，调用方需要走审批。 */
  approvalRequired: boolean;
}

/** 对当前计划做纯预览：算出影响面但不写任何状态。 */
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

// ── 纯补丁应用 ──────────────────────────────────────────────────────────────────

/**
 * 把类型化的块操作应用到计划上并把 revision 加一。纯函数，不改入参；
 * 结果落库前由调用方再过一次 `validateCreativePlan`。
 * upsert 系列按 id 原地替换（保持原有位置），remove 系列按 id 过滤。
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

/** {@link commitPlanPatch} 的入参。 */
export interface CommitPlanPatchInput {
  patch: PlanPatch;
  requestId: string;
}

/**
 * 校验后原子提交一个补丁：基于过期修订的补丁不会被应用。
 *
 * 顺序固定：先按 `requestId` 查历史证明判重放（内容不同即冲突），再比 `planId`，
 * 最后比 `baseRevision` —— 过期基线返回可重试的 `version_conflict`，附带双方版本号。
 * 通过后应用补丁、校验结果，再交给 {@link saveCreativePlan} 落库（哈希用补丁自身的哈希）。
 */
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
  // 重放判定先于基线过期判定：历史证明跨修订留存，所以旧请求仍能幂等返回，
  // 而同一个 requestId 换了内容则是冲突。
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
