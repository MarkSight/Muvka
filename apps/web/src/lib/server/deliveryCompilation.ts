/**
 * 全片合集的命令与查询 owner：把各集已出厂的成片按集序拼成一部（成员是各集成片，不是镜头）。
 *
 * 数据流：交付页与装配 worker → 本模块 → `delivery_compilations`、`delivery_compilation_members`；
 * 合集产物候选（`media_candidates.targetKind = "delivery_compilation"`）也只在这里写入。
 * 成员资格（D-510）：本项目剧集的成功时间线，非草稿（时间线 key 带 `final` 段）、画幅与语言同合集、
 * 输出候选仍是该时间线的成功成片、该候选当前最新的出厂门禁运行为 `pass`。
 * 不变量：
 *   1. 成员只在 `preview` 状态增删与重排；一集在合集内只出现一次；顺序 `ord` 从 0 连续。
 *   2. 合集源指纹 = 成员（时间线 id + 时间线源指纹 + 输出候选 id + 门禁运行 id）的有序列表指纹。
 *      读时重算，任一成员不再满足资格或指纹不同即过期（`stale`）；启动 / 重试入口还会把状态写成 `stale`。
 *   3. 状态迁移一律带「当前状态」条件更新，`changes !== 1` 视为并发冲突返回 `version_conflict`。
 *   4. 启动要求项目的每一集都已在合集里，缺集返回 `invalid_relation`（details.reason = `series_blocked`）。
 * 状态：`preview → queued → running → succeeded`；`failed` / `cancelled` 可 `retry` 回 `queued`；
 * `stale` 不可再启动，需新建合集（换 key）。
 * 权限：所有读写都带 `projectId` 过滤，跨项目 id 一律 `not_found`。
 */

import { createHash } from "node:crypto";
import {
  type MarkArtLandDb,
  deliveryCompilationMembers,
  deliveryCompilations,
  deliveryGateRuns,
  deliveryTimelines,
  mediaCandidates,
  scriptEpisodes,
} from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { canonicalJsonStringify } from "@markartland/shared/canonicalJson";
import { and, asc, desc, eq } from "drizzle-orm";
import { auditOwner } from "./audit/auditOwner";
import {
  type DomainFailure,
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./dataObjects/contracts";

/** 合集状态取值；`stale` 既会落库，也会在读快照时按指纹重算得出。 */
export const DELIVERY_COMPILATION_STATUSES = [
  "preview",
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "stale",
] as const;
export type DeliveryCompilationStatus = (typeof DELIVERY_COMPILATION_STATUSES)[number];

export type DeliveryCompilation = typeof deliveryCompilations.$inferSelect;
export type DeliveryCompilationMember = typeof deliveryCompilationMembers.$inferSelect;

/** 合集快照：行、有序成员与过期判定。 */
export interface DeliveryCompilationSnapshot {
  compilation: DeliveryCompilation;
  members: DeliveryCompilationMember[];
  /** 存储状态；读时判过期则为 `stale`。 */
  effectiveStatus: DeliveryCompilationStatus;
  stale: boolean;
  /** 过期原因；不过期为 null。 */
  staleReason: string | null;
}

/** 新建合集入参；`transition` 是集间过渡参数（单位 ms），缺省空对象 = 硬切。 */
export interface CreateDeliveryCompilationInput {
  compilationKey: string;
  aspectRatio: string;
  locale: string;
  transition?: Record<string, unknown>;
}

function projectIdFrom(context: OperationContext): string | null {
  return context.projectId?.trim() || null;
}

function required(value: string | null | undefined): string | null {
  return value?.trim() || null;
}

function isFailure<T>(value: DomainResult<T>): value is DomainFailure {
  return !value.ok;
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(canonicalJsonStringify(value)).digest("hex");
}

function traceWrite(
  context: OperationContext,
  action: string,
  compilationId: string,
  status: DeliveryCompilationStatus,
): void {
  auditOwner.event("state_write", {
    aggregate: "delivery_compilations",
    action,
    compilationId,
    status,
    projectId: context.projectId ?? null,
    actor: context.actor,
    source: context.source,
    operationId: context.operationId,
  });
}

function ownedCompilation(db: MarkArtLandDb, projectId: string, id: string) {
  return db
    .select()
    .from(deliveryCompilations)
    .where(and(eq(deliveryCompilations.projectId, projectId), eq(deliveryCompilations.id, id)))
    .get();
}

function membersOf(db: MarkArtLandDb, projectId: string, compilationId: string) {
  return db
    .select()
    .from(deliveryCompilationMembers)
    .where(
      and(
        eq(deliveryCompilationMembers.projectId, projectId),
        eq(deliveryCompilationMembers.compilationId, compilationId),
      ),
    )
    .orderBy(asc(deliveryCompilationMembers.ord))
    .all();
}

interface MemberEvidence {
  timelineId: string;
  timelineSourceFingerprint: string;
  outputCandidateId: string;
  outputGateRunId: string;
}

/**
 * 判一集成片是否满足成员资格并取证。剧集 / 时间线不属于本项目 → `not_found`；
 * 其余不满足（草稿、未成功、画幅或语言不符、输出候选不是成功成片、门禁非 pass）→ `invalid_relation`。
 */
function memberEvidence(
  db: MarkArtLandDb,
  projectId: string,
  compilation: Pick<DeliveryCompilation, "aspectRatio" | "locale">,
  scriptEpisodeId: string,
  timelineId: string,
): DomainResult<MemberEvidence> {
  const episode = db
    .select({ id: scriptEpisodes.id })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, scriptEpisodeId)))
    .get();
  if (!episode) return domainFailure("not_found", "Script episode not found");
  const timeline = db
    .select()
    .from(deliveryTimelines)
    .where(and(eq(deliveryTimelines.projectId, projectId), eq(deliveryTimelines.id, timelineId)))
    .get();
  if (!timeline) return domainFailure("not_found", "Delivery timeline not found");
  // 时间线 key 形如 `ep:<episodeId>:<aspect>:<locale>:<draft|final>:<hash>`，画幅本身带冒号，所以按前缀比对。
  const finalPrefix = `ep:${scriptEpisodeId}:${compilation.aspectRatio}:${compilation.locale}:final:`;
  if (!timeline.timelineKey.startsWith(finalPrefix))
    return domainFailure(
      "invalid_relation",
      "Timeline is not a final-mode assembly of this episode with the compilation aspect and locale",
    );
  if (
    timeline.status !== "succeeded" ||
    timeline.aspectRatio !== compilation.aspectRatio ||
    timeline.locale !== compilation.locale ||
    !timeline.outputCandidateId
  )
    return domainFailure("invalid_relation", "Timeline has no succeeded output");
  const candidate = db
    .select()
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, projectId),
        eq(mediaCandidates.id, timeline.outputCandidateId),
      ),
    )
    .get();
  if (
    !candidate ||
    candidate.targetKind !== "delivery_timeline" ||
    candidate.targetId !== timeline.id ||
    candidate.mediaKind !== "video_composite" ||
    candidate.state !== "succeeded" ||
    !candidate.filePath
  )
    return domainFailure("invalid_relation", "Timeline output is not a completed composite");
  const gate = db
    .select()
    .from(deliveryGateRuns)
    .where(
      and(
        eq(deliveryGateRuns.projectId, projectId),
        eq(deliveryGateRuns.candidateKind, "media_candidate"),
        eq(deliveryGateRuns.candidateId, candidate.id),
      ),
    )
    .orderBy(desc(deliveryGateRuns.createdAt), desc(deliveryGateRuns.id))
    .get();
  if (!gate || gate.status !== "pass")
    return domainFailure("invalid_relation", "Episode output has not passed the delivery gate");
  return domainSuccess({
    timelineId: timeline.id,
    timelineSourceFingerprint: timeline.sourceFingerprint,
    outputCandidateId: candidate.id,
    outputGateRunId: gate.id,
  });
}

function evidenceFingerprint(evidence: MemberEvidence[]): string {
  return fingerprint(evidence);
}

/** 读快照：按成员当前事实重算指纹，成员失去资格或指纹不同即过期。 */
function readSnapshot(
  db: MarkArtLandDb,
  projectId: string,
  compilationId: string,
): DomainResult<DeliveryCompilationSnapshot> {
  const compilation = ownedCompilation(db, projectId, compilationId);
  if (!compilation) return domainFailure("not_found", "Delivery compilation not found");
  const members = membersOf(db, projectId, compilation.id);
  const evidence: MemberEvidence[] = [];
  let staleReason: string | null = null;
  for (const member of members) {
    const current = memberEvidence(
      db,
      projectId,
      compilation,
      member.scriptEpisodeId,
      member.timelineId,
    );
    if (isFailure(current)) {
      staleReason = `Member ${member.scriptEpisodeId} no longer qualifies: ${current.message}`;
      break;
    }
    evidence.push(current.value);
  }
  if (!staleReason && evidenceFingerprint(evidence) !== compilation.sourceFingerprint)
    staleReason = "Compilation source fingerprint changed";
  const stale = compilation.status === "stale" || staleReason !== null;
  return domainSuccess({
    compilation,
    members,
    effectiveStatus: stale ? "stale" : (compilation.status as DeliveryCompilationStatus),
    stale,
    staleReason: stale ? (staleReason ?? "Compilation is stale") : null,
  });
}

/** 把合集落库为 stale 并返回失败；条件带原状态，并发下只有一个调用者写成。 */
function markStale(
  db: MarkArtLandDb,
  context: OperationContext,
  compilation: DeliveryCompilation,
  reason: string,
): DomainFailure {
  db.update(deliveryCompilations)
    .set({ status: "stale", errorCode: "compilation_stale", updatedAt: now() })
    .where(
      and(
        eq(deliveryCompilations.projectId, compilation.projectId),
        eq(deliveryCompilations.id, compilation.id),
        eq(deliveryCompilations.status, compilation.status),
      ),
    )
    .run();
  traceWrite(context, "mark_stale", compilation.id, "stale");
  return domainFailure("invalid_transition", "Delivery compilation inputs changed", {
    details: { reason: "compilation_stale", detail: reason },
  });
}

/** 项目里没有进入合集的剧集 id（按剧集序号升序）；无剧集时也算阻断。 */
function missingEpisodeIds(
  db: MarkArtLandDb,
  projectId: string,
  members: DeliveryCompilationMember[],
): string[] {
  const present = new Set(members.map((member) => member.scriptEpisodeId));
  return db
    .select({ id: scriptEpisodes.id })
    .from(scriptEpisodes)
    .where(eq(scriptEpisodes.projectId, projectId))
    .orderBy(asc(scriptEpisodes.episode))
    .all()
    .map((episode) => episode.id)
    .filter((id) => !present.has(id));
}

function seriesBlocked(
  db: MarkArtLandDb,
  projectId: string,
  members: DeliveryCompilationMember[],
): DomainFailure | null {
  const missing = missingEpisodeIds(db, projectId, members);
  if (missing.length === 0 && members.length > 0) return null;
  return domainFailure(
    "invalid_relation",
    "series_blocked: every episode needs a delivered final",
    {
      details: { reason: "series_blocked", missingEpisodeIds: missing },
    },
  );
}

/** 新建（或按 key 复用）一个空的 preview 合集；同 key 但画幅或语言不同 → `already_exists`。 */
export function createDeliveryCompilation(
  db: MarkArtLandDb,
  context: OperationContext,
  input: CreateDeliveryCompilationInput,
): DomainResult<DeliveryCompilationSnapshot> {
  const projectId = projectIdFrom(context);
  const key = required(input.compilationKey);
  const aspectRatio = required(input.aspectRatio);
  const locale = required(input.locale);
  if (!projectId || !key || !aspectRatio || !locale)
    return domainFailure(
      "invalid_input",
      "projectId, compilationKey, aspectRatio and locale are required",
    );
  const existing = db
    .select()
    .from(deliveryCompilations)
    .where(
      and(
        eq(deliveryCompilations.projectId, projectId),
        eq(deliveryCompilations.compilationKey, key),
      ),
    )
    .get();
  if (existing) {
    if (existing.aspectRatio !== aspectRatio || existing.locale !== locale)
      return domainFailure(
        "already_exists",
        "Compilation key already exists with another aspect or locale",
      );
    const snapshot = readSnapshot(db, projectId, existing.id);
    return isFailure(snapshot) ? snapshot : domainSuccess(snapshot.value, [], { reused: true });
  }
  const timestamp = now();
  const id = newId("dcp");
  db.insert(deliveryCompilations)
    .values({
      id,
      projectId,
      compilationKey: key,
      sourceFingerprint: evidenceFingerprint([]),
      aspectRatio,
      locale,
      status: "preview",
      transition: input.transition ?? {},
      createdAt: timestamp,
      updatedAt: timestamp,
    })
    .run();
  traceWrite(context, "create", id, "preview");
  return readSnapshot(db, projectId, id);
}

/** 读一个合集快照；不属于当前项目 → `not_found`。 */
export function getDeliveryCompilation(
  db: MarkArtLandDb,
  context: OperationContext,
  compilationId: string,
): DomainResult<DeliveryCompilationSnapshot> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  return readSnapshot(db, projectId, compilationId.trim());
}

/** 列出项目内的合集行，按更新时间倒序；缺 projectId 返回空数组。 */
export function listDeliveryCompilations(
  db: MarkArtLandDb,
  context: OperationContext,
): DeliveryCompilation[] {
  const projectId = projectIdFrom(context);
  if (!projectId) return [];
  return db
    .select()
    .from(deliveryCompilations)
    .where(eq(deliveryCompilations.projectId, projectId))
    .orderBy(desc(deliveryCompilations.updatedAt), asc(deliveryCompilations.id))
    .all();
}

/** 成员变化后重算并写回源指纹；成员此时都满足资格（刚验过），取证失败按过期处理不应发生。 */
function refreshFingerprint(db: MarkArtLandDb, compilation: DeliveryCompilation): void {
  const evidence: MemberEvidence[] = [];
  for (const member of membersOf(db, compilation.projectId, compilation.id)) {
    const current = memberEvidence(
      db,
      compilation.projectId,
      compilation,
      member.scriptEpisodeId,
      member.timelineId,
    );
    if (isFailure(current))
      throw new Error(`compilation_member_unqualified:${member.scriptEpisodeId}`);
    evidence.push(current.value);
  }
  db.update(deliveryCompilations)
    .set({ sourceFingerprint: evidenceFingerprint(evidence), updatedAt: now() })
    .where(eq(deliveryCompilations.id, compilation.id))
    .run();
}

/** 两段式重写成员顺序（先写负值避开 `(compilation_id, ord)` 唯一约束）；入参是按新顺序排好的剧集 id。 */
function rewriteOrder(db: MarkArtLandDb, compilationId: string, episodeIds: string[]): void {
  const update = (episodeId: string, ord: number) =>
    db
      .update(deliveryCompilationMembers)
      .set({ ord })
      .where(
        and(
          eq(deliveryCompilationMembers.compilationId, compilationId),
          eq(deliveryCompilationMembers.scriptEpisodeId, episodeId),
        ),
      )
      .run();
  episodeIds.forEach((episodeId, index) => update(episodeId, -(index + 1)));
  episodeIds.forEach((episodeId, index) => update(episodeId, index));
}

function editablePreview(
  db: MarkArtLandDb,
  projectId: string,
  compilationId: string,
): DomainResult<DeliveryCompilation> {
  const compilation = ownedCompilation(db, projectId, compilationId.trim());
  if (!compilation) return domainFailure("not_found", "Delivery compilation not found");
  if (compilation.status !== "preview")
    return domainFailure(
      "invalid_transition",
      `${compilation.status} compilation members cannot change`,
    );
  return domainSuccess(compilation);
}

/** 在末尾追加一集成片；不满足资格见 {@link memberEvidence}，已在合集内 → `already_exists`。 */
export function addCompilationMember(
  db: MarkArtLandDb,
  context: OperationContext,
  compilationId: string,
  input: { scriptEpisodeId: string; timelineId: string },
): DomainResult<DeliveryCompilationSnapshot> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  return db.transaction((tx) => {
    const editable = editablePreview(tx as unknown as MarkArtLandDb, projectId, compilationId);
    if (isFailure(editable)) return editable;
    const database = tx as unknown as MarkArtLandDb;
    const compilation = editable.value;
    const existing = membersOf(database, projectId, compilation.id);
    if (existing.some((member) => member.scriptEpisodeId === input.scriptEpisodeId))
      return domainFailure("already_exists", "Episode is already in the compilation");
    const evidence = memberEvidence(
      database,
      projectId,
      compilation,
      input.scriptEpisodeId,
      input.timelineId,
    );
    if (isFailure(evidence)) return evidence;
    database
      .insert(deliveryCompilationMembers)
      .values({
        id: newId("dcm"),
        projectId,
        compilationId: compilation.id,
        ord: existing.length,
        scriptEpisodeId: input.scriptEpisodeId,
        timelineId: evidence.value.timelineId,
        outputCandidateId: evidence.value.outputCandidateId,
        outputGateRunId: evidence.value.outputGateRunId,
        createdAt: now(),
      })
      .run();
    refreshFingerprint(database, compilation);
    traceWrite(context, "add_member", compilation.id, "preview");
    return readSnapshot(database, projectId, compilation.id);
  });
}

/** 移除一集并让顺序重新连续；该集不在合集内 → `not_found`。 */
export function removeCompilationMember(
  db: MarkArtLandDb,
  context: OperationContext,
  compilationId: string,
  scriptEpisodeId: string,
): DomainResult<DeliveryCompilationSnapshot> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  return db.transaction((tx) => {
    const database = tx as unknown as MarkArtLandDb;
    const editable = editablePreview(database, projectId, compilationId);
    if (isFailure(editable)) return editable;
    const compilation = editable.value;
    const existing = membersOf(database, projectId, compilation.id);
    if (!existing.some((member) => member.scriptEpisodeId === scriptEpisodeId))
      return domainFailure("not_found", "Episode is not in the compilation");
    database
      .delete(deliveryCompilationMembers)
      .where(
        and(
          eq(deliveryCompilationMembers.compilationId, compilation.id),
          eq(deliveryCompilationMembers.scriptEpisodeId, scriptEpisodeId),
        ),
      )
      .run();
    rewriteOrder(
      database,
      compilation.id,
      existing.map((member) => member.scriptEpisodeId).filter((id) => id !== scriptEpisodeId),
    );
    refreshFingerprint(database, compilation);
    traceWrite(context, "remove_member", compilation.id, "preview");
    return readSnapshot(database, projectId, compilation.id);
  });
}

/** 按给定剧集 id 顺序重排成员；入参必须恰好是当前成员集合的一个排列，否则 `invalid_input`。 */
export function reorderCompilationMembers(
  db: MarkArtLandDb,
  context: OperationContext,
  compilationId: string,
  episodeIds: string[],
): DomainResult<DeliveryCompilationSnapshot> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  return db.transaction((tx) => {
    const database = tx as unknown as MarkArtLandDb;
    const editable = editablePreview(database, projectId, compilationId);
    if (isFailure(editable)) return editable;
    const compilation = editable.value;
    const current = membersOf(database, projectId, compilation.id).map(
      (member) => member.scriptEpisodeId,
    );
    if (
      episodeIds.length !== current.length ||
      new Set(episodeIds).size !== episodeIds.length ||
      !episodeIds.every((id) => current.includes(id))
    )
      return domainFailure("invalid_input", "Order must be a permutation of the current members");
    rewriteOrder(database, compilation.id, episodeIds);
    refreshFingerprint(database, compilation);
    traceWrite(context, "reorder_members", compilation.id, "preview");
    return readSnapshot(database, projectId, compilation.id);
  });
}

const ACTIVE_STATUSES = ["queued", "running", "succeeded"];

/**
 * 把 `preview` 合集交给一个任务：转 `queued` 并记下 `taskId`。
 *
 * 过期先标 stale 再失败；缺集 → `invalid_relation`（series_blocked）；已是 `queued` / `running` /
 * `succeeded` 且属于同一任务时幂等返回，属于别的任务 → `already_exists`。
 */
export function startDeliveryCompilation(
  db: MarkArtLandDb,
  context: OperationContext,
  compilationId: string,
  taskId: string,
): DomainResult<DeliveryCompilationSnapshot> {
  const projectId = projectIdFrom(context);
  const normalizedTaskId = required(taskId);
  if (!projectId || !normalizedTaskId)
    return domainFailure("invalid_input", "projectId and taskId are required");
  const snapshot = readSnapshot(db, projectId, compilationId.trim());
  if (isFailure(snapshot)) return snapshot;
  const current = snapshot.value.compilation;
  if (snapshot.value.stale)
    return markStale(db, context, current, snapshot.value.staleReason ?? "source changed");
  if (ACTIVE_STATUSES.includes(current.status)) {
    if (current.taskId !== normalizedTaskId)
      return domainFailure(
        "already_exists",
        "Delivery compilation already belongs to another task",
      );
    return domainSuccess(snapshot.value, [], { reused: true });
  }
  if (current.status !== "preview")
    return domainFailure("invalid_transition", `${current.status} compilation cannot start`);
  const blocked = seriesBlocked(db, projectId, snapshot.value.members);
  if (blocked) return blocked;
  const transition = db
    .update(deliveryCompilations)
    .set({ status: "queued", taskId: normalizedTaskId, errorCode: null, updatedAt: now() })
    .where(
      and(
        eq(deliveryCompilations.projectId, projectId),
        eq(deliveryCompilations.id, current.id),
        eq(deliveryCompilations.status, "preview"),
      ),
    )
    .run();
  if (transition.changes !== 1) {
    const concurrent = ownedCompilation(db, projectId, current.id);
    if (
      concurrent &&
      ACTIVE_STATUSES.includes(concurrent.status) &&
      concurrent.taskId === normalizedTaskId
    )
      return readSnapshot(db, projectId, current.id);
    return domainFailure("version_conflict", "Delivery compilation changed while starting", {
      retryable: true,
    });
  }
  traceWrite(context, "start", current.id, "queued");
  return readSnapshot(db, projectId, current.id);
}

/** worker 读合集：要求任务持有该合集且处于 `queued` / `running`，过期直接失败。 */
export function readDeliveryCompilationForWorker(
  db: MarkArtLandDb,
  projectId: string,
  compilationId: string,
  taskId: string,
): DomainResult<DeliveryCompilationSnapshot> {
  const normalizedProjectId = required(projectId);
  const normalizedTaskId = required(taskId);
  if (!normalizedProjectId || !normalizedTaskId)
    return domainFailure("invalid_input", "projectId and taskId are required");
  const snapshot = readSnapshot(db, normalizedProjectId, compilationId.trim());
  if (isFailure(snapshot)) return snapshot;
  if (snapshot.value.stale)
    return domainFailure("invalid_transition", "Delivery compilation inputs changed", {
      details: { reason: "compilation_stale", detail: snapshot.value.staleReason },
    });
  if (!["queued", "running"].includes(snapshot.value.compilation.status))
    return domainFailure("invalid_transition", "Delivery compilation is not runnable");
  if (snapshot.value.compilation.taskId !== normalizedTaskId)
    return domainFailure("invalid_relation", "Task does not own the delivery compilation");
  return snapshot;
}

/** worker 状态迁移的公共实现：校验任务归属、过期先标 stale、已是目标状态幂等读回，再带当前状态条件更新。 */
function workerTransition(
  db: MarkArtLandDb,
  context: OperationContext,
  compilationId: string,
  taskId: string,
  from: DeliveryCompilationStatus[],
  to: DeliveryCompilationStatus,
  values: Partial<typeof deliveryCompilations.$inferInsert> = {},
): DomainResult<DeliveryCompilationSnapshot> {
  const projectId = projectIdFrom(context);
  const normalizedTaskId = required(taskId);
  if (!projectId || !normalizedTaskId)
    return domainFailure("invalid_input", "projectId and taskId are required");
  const snapshot = readSnapshot(db, projectId, compilationId.trim());
  if (isFailure(snapshot)) return snapshot;
  const current = snapshot.value.compilation;
  if (current.taskId !== normalizedTaskId)
    return domainFailure("invalid_relation", "Task does not own the delivery compilation");
  if (current.status === to) return snapshot;
  if (snapshot.value.stale)
    return markStale(db, context, current, snapshot.value.staleReason ?? "source changed");
  if (!from.includes(current.status as DeliveryCompilationStatus))
    return domainFailure("invalid_transition", `${current.status} compilation cannot become ${to}`);
  const transition = db
    .update(deliveryCompilations)
    .set({ ...values, status: to, updatedAt: now() })
    .where(
      and(
        eq(deliveryCompilations.projectId, projectId),
        eq(deliveryCompilations.id, current.id),
        eq(deliveryCompilations.status, current.status),
      ),
    )
    .run();
  if (transition.changes !== 1) {
    const concurrent = ownedCompilation(db, projectId, current.id);
    if (concurrent?.status === to && concurrent.taskId === normalizedTaskId)
      return readSnapshot(db, projectId, current.id);
    return domainFailure(
      "version_conflict",
      "Delivery compilation changed during worker transition",
      {
        retryable: true,
      },
    );
  }
  traceWrite(context, to, current.id, to);
  return readSnapshot(db, projectId, current.id);
}

/** `queued → running`，同时记 `startedAt`。 */
export function markDeliveryCompilationRunning(
  db: MarkArtLandDb,
  context: OperationContext,
  compilationId: string,
  taskId: string,
): DomainResult<DeliveryCompilationSnapshot> {
  return workerTransition(db, context, compilationId, taskId, ["queued"], "running", {
    startedAt: now(),
  });
}

/**
 * `running → succeeded`：同一事务里写合集产物候选（`targetKind = delivery_compilation`、
 * `video_composite`、已有 `filePath`，路径是 Data Root 相对引用）并挂为输出。已是 `succeeded` 时
 * 直接读回，不再写第二个候选。
 */
export function completeDeliveryCompilation(
  db: MarkArtLandDb,
  context: OperationContext,
  compilationId: string,
  taskId: string,
  outputFilePath: string,
): DomainResult<DeliveryCompilationSnapshot> {
  const projectId = projectIdFrom(context);
  const filePath = required(outputFilePath);
  if (!projectId || !filePath)
    return domainFailure("invalid_input", "projectId and outputFilePath are required");
  return db.transaction((tx) => {
    const database = tx as unknown as MarkArtLandDb;
    const current = ownedCompilation(database, projectId, compilationId.trim());
    if (current?.status === "succeeded") return readSnapshot(database, projectId, current.id);
    const candidateId = newId("dcc");
    const result = workerTransition(
      database,
      context,
      compilationId,
      taskId,
      ["running"],
      "succeeded",
      { outputCandidateId: candidateId, errorCode: null, completedAt: now() },
    );
    if (isFailure(result)) return result;
    database
      .insert(mediaCandidates)
      .values({
        id: candidateId,
        projectId,
        targetKind: "delivery_compilation",
        targetId: result.value.compilation.id,
        mediaKind: "video_composite",
        filePath,
        state: "succeeded",
        inputFingerprint: result.value.compilation.sourceFingerprint,
        selected: false,
        createdAt: now(),
      })
      .run();
    return result;
  });
}

/** `queued` / `running → failed`，清输出并记错误码与完成时间。 */
export function failDeliveryCompilation(
  db: MarkArtLandDb,
  context: OperationContext,
  compilationId: string,
  taskId: string,
  errorCode: string,
): DomainResult<DeliveryCompilationSnapshot> {
  const code = required(errorCode);
  if (!code) return domainFailure("invalid_input", "errorCode is required");
  return workerTransition(db, context, compilationId, taskId, ["queued", "running"], "failed", {
    outputCandidateId: null,
    errorCode: code,
    completedAt: now(),
  });
}

/** 取消：`preview` / `queued` / `running` / `failed` 可取消；已是 `cancelled` 幂等；`succeeded` / `stale` 不可。 */
export function cancelDeliveryCompilation(
  db: MarkArtLandDb,
  context: OperationContext,
  compilationId: string,
): DomainResult<DeliveryCompilationSnapshot> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = ownedCompilation(db, projectId, compilationId.trim());
  if (!current) return domainFailure("not_found", "Delivery compilation not found");
  if (current.status === "cancelled") return readSnapshot(db, projectId, current.id);
  if (!["preview", "queued", "running", "failed"].includes(current.status))
    return domainFailure("invalid_transition", `${current.status} compilation cannot be cancelled`);
  const timestamp = now();
  const transition = db
    .update(deliveryCompilations)
    .set({
      status: "cancelled",
      outputCandidateId: null,
      errorCode: "cancelled",
      updatedAt: timestamp,
      completedAt: timestamp,
    })
    .where(
      and(
        eq(deliveryCompilations.projectId, projectId),
        eq(deliveryCompilations.id, current.id),
        eq(deliveryCompilations.status, current.status),
      ),
    )
    .run();
  if (transition.changes !== 1) {
    const concurrent = ownedCompilation(db, projectId, current.id);
    if (concurrent?.status === "cancelled") return readSnapshot(db, projectId, current.id);
    return domainFailure("version_conflict", "Delivery compilation changed while cancelling", {
      retryable: true,
    });
  }
  traceWrite(context, "cancel", current.id, "cancelled");
  return readSnapshot(db, projectId, current.id);
}

/** 重试：`failed` / `cancelled → queued`，换绑任务并清上次的输出、错误码与起止时间；过期或缺集不可重试。 */
export function retryDeliveryCompilation(
  db: MarkArtLandDb,
  context: OperationContext,
  compilationId: string,
  taskId: string,
): DomainResult<DeliveryCompilationSnapshot> {
  const projectId = projectIdFrom(context);
  const normalizedTaskId = required(taskId);
  if (!projectId || !normalizedTaskId)
    return domainFailure("invalid_input", "projectId and taskId are required");
  const snapshot = readSnapshot(db, projectId, compilationId.trim());
  if (isFailure(snapshot)) return snapshot;
  const current = snapshot.value.compilation;
  if (snapshot.value.stale)
    return markStale(db, context, current, snapshot.value.staleReason ?? "source changed");
  if (current.status === "queued" && current.taskId === normalizedTaskId)
    return domainSuccess(snapshot.value, [], { reused: true });
  if (!["failed", "cancelled"].includes(current.status))
    return domainFailure("invalid_transition", `${current.status} compilation cannot retry`);
  const blocked = seriesBlocked(db, projectId, snapshot.value.members);
  if (blocked) return blocked;
  const transition = db
    .update(deliveryCompilations)
    .set({
      status: "queued",
      taskId: normalizedTaskId,
      outputCandidateId: null,
      errorCode: null,
      startedAt: null,
      completedAt: null,
      updatedAt: now(),
    })
    .where(
      and(
        eq(deliveryCompilations.projectId, projectId),
        eq(deliveryCompilations.id, current.id),
        eq(deliveryCompilations.status, current.status),
      ),
    )
    .run();
  if (transition.changes !== 1)
    return domainFailure("version_conflict", "Delivery compilation changed while retrying", {
      retryable: true,
    });
  traceWrite(context, "retry", current.id, "queued");
  return readSnapshot(db, projectId, current.id);
}

/** 清除合集及其成员；`queued` / `running` 不可清除（先取消）。产物候选行不在这里删，交给媒体回收。 */
export function deleteDeliveryCompilation(
  db: MarkArtLandDb,
  context: OperationContext,
  compilationId: string,
): DomainResult<{ compilationId: string }> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = ownedCompilation(db, projectId, compilationId.trim());
  if (!current) return domainFailure("not_found", "Delivery compilation not found");
  if (["queued", "running"].includes(current.status))
    return domainFailure("invalid_transition", `${current.status} compilation cannot be deleted`);
  db.transaction((tx) => {
    tx.delete(deliveryCompilationMembers)
      .where(
        and(
          eq(deliveryCompilationMembers.projectId, projectId),
          eq(deliveryCompilationMembers.compilationId, current.id),
        ),
      )
      .run();
    tx.delete(deliveryCompilations)
      .where(
        and(eq(deliveryCompilations.projectId, projectId), eq(deliveryCompilations.id, current.id)),
      )
      .run();
  });
  traceWrite(context, "delete", current.id, current.status as DeliveryCompilationStatus);
  return domainSuccess({ compilationId: current.id });
}
