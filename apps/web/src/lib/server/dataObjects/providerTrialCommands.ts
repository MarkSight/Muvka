/**
 * 个人连接试生成的命令与查询 owner（模型参数设计 D-1211）：行的创建、状态推进、保留裁剪与清理。
 *
 * 数据通道：试生成路由 → {@link createProviderTrial}（单事务内判活动、插入、裁剪）→ 任务中心
 * `provider_trial` → worker 经 {@link markTrialRunning} / {@link settleTrial} 写回；路由与界面只读
 * {@link listTrialsForConfig} 给出的视图。
 * 边界：按用户而不是按项目隔离，所有读入口带 `userId`，他人的行一律按不存在处理；结果文件只存在于
 * Data Root 的 `provider-trials/<userId>/` 下，不登记媒体版本（诊断产物不能被配方引用）。
 * 不变量：同一连接同时最多一个活动（queued / running）试生成；终态幂等，已终态不再改；每个用户每个
 * 连接只保留最近 20 条，被裁行的结果文件随行删除。视图从不包含凭证指纹与文件的内部引用。
 * 被 `ownershipPolicy.test.ts` 按源码文本扫描：本文件是 `provider_trials` 的命令与查询 owner。
 */
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { type MuvkaDb, providerTrials, resolveDataPath } from "@muvka/db";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import type { RedactedExchange } from "../providerExchangeRecorder";
import { type DomainResult, domainFailure, domainSuccess } from "./contracts";

/** 每个用户每个连接保留的试生成条数。 */
export const PROVIDER_TRIAL_RETENTION = 20;
/** 脱敏后错误详情的长度上限，单位字符。 */
export const PROVIDER_TRIAL_ERROR_DETAIL_MAX = 512;

/** 试生成的模型类别。 */
export type ProviderTrialKind = "image" | "video" | "tts";
/** 试生成的五个状态，是任务五态的镜像。 */
export type ProviderTrialState = "queued" | "running" | "succeeded" | "failed" | "cancelled";

type TrialRow = typeof providerTrials.$inferSelect;

const ACTIVE_STATES: readonly ProviderTrialState[] = ["queued", "running"];

/** 给界面的视图：不含凭证指纹，结果以受控媒体路由地址呈现。 */
export interface ProviderTrialView {
  id: string;
  modelName: string;
  kind: ProviderTrialKind;
  state: ProviderTrialState;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  requestParams: Record<string, unknown>;
  exchanges: RedactedExchange[];
  omittedExchanges: number;
  result: { url: string; mediaType: string } | null;
  error: { code: string; detail: string | null } | null;
}

/** 同一个 (用户, requestId) 恒得到同一个行 id，幂等不需要额外的列。 */
export function trialIdFor(userId: string, requestId: string): string {
  const digest = createHash("sha256").update(`${userId}\0${requestId}`).digest("hex");
  return `ptr_${digest.slice(0, 24)}`;
}

/** 删除结果文件；文件已不存在或路径无法解析都不算失败。 */
function removeResultFile(resultRef: string | null): void {
  if (!resultRef) return;
  try {
    rmSync(resolveDataPath(resultRef), { force: true });
  } catch {
    // 清理是尽力而为：残留文件不影响行语义，下次裁剪不会再引用它
  }
}

/** 创建试生成所需的输入；`credentialFingerprint` 是创建时已存凭证的指纹，worker 执行前核对。 */
export interface CreateProviderTrialInput {
  userId: string;
  /** 客户端幂等键；同用户同键直接返回已有行。 */
  requestId: string;
  providerConfigId: string;
  providerId: string;
  modelName: string;
  kind: ProviderTrialKind;
  credentialFingerprint: string;
  /** 实际发送的最小参数摘要，不含凭证。 */
  requestParams: Record<string, unknown>;
}

/**
 * 创建一条排队中的试生成。
 *
 * 同 requestId 已有行时直接复用（`reused: true`）；同连接已有活动试生成返回 `already_exists`
 * 且 `details.reason === "trial_active"`。成功后在同一事务里裁剪到最近 20 条，事务提交后再删被裁行
 * 的结果文件。
 */
export function createProviderTrial(
  db: MuvkaDb,
  input: CreateProviderTrialInput,
): DomainResult<TrialRow> {
  const id = trialIdFor(input.userId, input.requestId);
  const pruned: string[] = [];
  const outcome = db.transaction((tx): DomainResult<TrialRow> => {
    const existing = tx.select().from(providerTrials).where(eq(providerTrials.id, id)).get();
    if (existing) return domainSuccess(existing, [], { reused: true });
    const active = tx
      .select({ id: providerTrials.id })
      .from(providerTrials)
      .where(
        and(
          eq(providerTrials.userId, input.userId),
          eq(providerTrials.providerConfigId, input.providerConfigId),
          inArray(providerTrials.state, [...ACTIVE_STATES]),
        ),
      )
      .get();
    if (active) {
      return domainFailure("already_exists", "A trial is already running on this connection", {
        details: { reason: "trial_active" },
      });
    }
    tx.insert(providerTrials)
      .values({
        id,
        userId: input.userId,
        providerConfigId: input.providerConfigId,
        providerId: input.providerId,
        modelName: input.modelName,
        kind: input.kind,
        state: "queued",
        credentialFingerprint: input.credentialFingerprint,
        requestParams: input.requestParams,
        exchanges: [],
        omittedExchanges: 0,
        createdAt: Date.now(),
      })
      .run();
    const ordered = tx
      .select({ id: providerTrials.id, resultRef: providerTrials.resultRef })
      .from(providerTrials)
      .where(
        and(
          eq(providerTrials.userId, input.userId),
          eq(providerTrials.providerConfigId, input.providerConfigId),
        ),
      )
      .orderBy(desc(providerTrials.createdAt), desc(providerTrials.id))
      .all();
    const stale = ordered.slice(PROVIDER_TRIAL_RETENTION);
    if (stale.length > 0) {
      tx.delete(providerTrials)
        .where(
          inArray(
            providerTrials.id,
            stale.map((row) => row.id),
          ),
        )
        .run();
      for (const row of stale) if (row.resultRef) pruned.push(row.resultRef);
    }
    const created = tx.select().from(providerTrials).where(eq(providerTrials.id, id)).get();
    return created
      ? domainSuccess(created)
      : domainFailure("operation_failed", "Trial row was not persisted");
  });
  for (const ref of pruned) removeResultFile(ref);
  return outcome;
}

/** 记录任务中心里对应的任务 id；只在行还没有任务时写，重放不覆盖。 */
export function attachTrialTask(db: MuvkaDb, trialId: string, taskId: string): void {
  db.update(providerTrials)
    .set({ taskId })
    .where(and(eq(providerTrials.id, trialId), isNull(providerTrials.taskId)))
    .run();
}

/** 按 id 读取行，不带用户校验；只给同一模块的 worker 路径用，路由必须走 {@link getTrialForUser}。 */
export function loadTrialRow(db: MuvkaDb, trialId: string): TrialRow | null {
  return db.select().from(providerTrials).where(eq(providerTrials.id, trialId)).get() ?? null;
}

/** 按用户读取一条试生成；非本人或不存在一律 `not_found`。 */
export function getTrialForUser(
  db: MuvkaDb,
  userId: string,
  trialId: string,
): DomainResult<TrialRow> {
  const row = db
    .select()
    .from(providerTrials)
    .where(and(eq(providerTrials.id, trialId), eq(providerTrials.userId, userId)))
    .get();
  return row ? domainSuccess(row) : domainFailure("not_found", "Trial not found");
}

/** queued → running；任何其他起始状态都是非法迁移。 */
export function markTrialRunning(db: MuvkaDb, trialId: string): DomainResult<TrialRow> {
  const updated = db
    .update(providerTrials)
    .set({ state: "running", startedAt: Date.now() })
    .where(and(eq(providerTrials.id, trialId), eq(providerTrials.state, "queued")))
    .returning()
    .get();
  if (updated) return domainSuccess(updated);
  const row = loadTrialRow(db, trialId);
  return row
    ? domainFailure("invalid_transition", `Trial is ${row.state}, not queued`)
    : domainFailure("not_found", "Trial not found");
}

/** 结算一条试生成的结果。 */
export interface SettleTrialInput {
  state: "succeeded" | "failed" | "cancelled";
  exchanges: unknown[];
  omittedExchanges: number;
  resultRef?: string;
  resultMediaType?: string;
  errorCode?: string;
  /** 调用方应已脱敏；本命令只做长度上限。 */
  errorDetail?: string;
}

/**
 * 把活动试生成结算到终态；已终态不改（终态幂等）。
 *
 * 返回 `applied`：`false` 表示行早已终态、本次没有写入，调用方若已写了结果文件要自己删掉。
 */
export function settleTrial(
  db: MuvkaDb,
  trialId: string,
  input: SettleTrialInput,
): DomainResult<{ trial: TrialRow; applied: boolean }> {
  const updated = db
    .update(providerTrials)
    .set({
      state: input.state,
      exchanges: input.exchanges,
      omittedExchanges: input.omittedExchanges,
      resultRef: input.resultRef ?? null,
      resultMediaType: input.resultMediaType ?? null,
      errorCode: input.errorCode ?? null,
      errorDetail: input.errorDetail?.slice(0, PROVIDER_TRIAL_ERROR_DETAIL_MAX) ?? null,
      finishedAt: Date.now(),
    })
    .where(and(eq(providerTrials.id, trialId), inArray(providerTrials.state, [...ACTIVE_STATES])))
    .returning()
    .get();
  if (updated) return domainSuccess({ trial: updated, applied: true });
  const row = loadTrialRow(db, trialId);
  return row
    ? domainSuccess({ trial: row, applied: false }, [], { reused: true })
    : domainFailure("not_found", "Trial not found");
}

/** 把一行投影成界面视图。 */
export function toProviderTrialView(row: TrialRow): ProviderTrialView {
  return {
    id: row.id,
    modelName: row.modelName,
    kind: row.kind as ProviderTrialKind,
    state: row.state as ProviderTrialState,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    requestParams: row.requestParams,
    exchanges: row.exchanges as RedactedExchange[],
    omittedExchanges: row.omittedExchanges,
    result:
      row.resultRef && row.resultMediaType
        ? { url: `/api/me/provider-trials/${row.id}/media`, mediaType: row.resultMediaType }
        : null,
    error: row.errorCode ? { code: row.errorCode, detail: row.errorDetail } : null,
  };
}

/** 某用户某连接最近的试生成（新在前，至多 20 条）。 */
export function listTrialsForConfig(
  db: MuvkaDb,
  userId: string,
  providerConfigId: string,
): ProviderTrialView[] {
  return db
    .select()
    .from(providerTrials)
    .where(
      and(eq(providerTrials.userId, userId), eq(providerTrials.providerConfigId, providerConfigId)),
    )
    .orderBy(desc(providerTrials.createdAt), desc(providerTrials.id))
    .limit(PROVIDER_TRIAL_RETENTION)
    .all()
    .map(toProviderTrialView);
}

/**
 * 删除某个连接的全部试生成行与结果文件，返回删除的行数；个人连接删除命令调用。
 * 仍在运行的任务由其 worker 在下次写回时发现行已不存在（`not_found`）而退出。
 */
export function deleteTrialsForConfig(
  db: MuvkaDb,
  userId: string,
  providerConfigId: string,
): number {
  const rows = db
    .select({ id: providerTrials.id, resultRef: providerTrials.resultRef })
    .from(providerTrials)
    .where(
      and(eq(providerTrials.userId, userId), eq(providerTrials.providerConfigId, providerConfigId)),
    )
    .all();
  if (rows.length === 0) return 0;
  db.delete(providerTrials)
    .where(
      inArray(
        providerTrials.id,
        rows.map((row) => row.id),
      ),
    )
    .run();
  for (const row of rows) removeResultFile(row.resultRef);
  return rows.length;
}

/** 删除一条行的结果文件（结算未应用或写回失败后清理孤儿文件用）。 */
export function discardTrialResultFile(resultRef: string | null): void {
  removeResultFile(resultRef);
}
