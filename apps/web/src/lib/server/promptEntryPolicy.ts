/**
 * 提示词准入判据：划开「手工撰写」与「快照授权的生产编译」，拒绝任何绕过标准服务的改写。
 *
 * 数据通道：`/prompts/generate` 与四个单对象 route → `prompt_generation` 任务的
 * `enqueueObjectPromptGeneration` / `authorObjectPrompt`（唯一改写 owner）→ 仅在需要判定
 * 时调用本模块的纯函数；production_v1 的编译路径用 `allowSnapshotCompilation` 决定能否覆盖既有文本。
 * 不变量：
 *   1. 手工锁定的提示词（`promptStatus` 为 `manual` 或 `locked`）任何路径都不得覆盖，快照编译也不行；
 *   2. 目标还没有提示词时首次生成一律放行，不看快照授权；
 *   3. 覆盖既有提示词必须带有效快照授权，否则返回未授权。
 * 边界：本模块不读库、不解析模型、不调 LLM，只做字段判定；`isSnapshotAuthorized` 只查字段是否非空，
 * 不比对 `canonicalHash` 的内容，也不校验快照与计划是否一致。
 */
import type { GenerationSnapshot } from "@markartland/shared";

// ── 快照授权（production_v1） ────────────────────────────────────────────

/**
 * 快照编译的授权结论。快照带有效的 `planRef` 与 `profileRef`（对应一次活动中的生产运行）即视为获授权，
 * 代表 E 服务已批准的冻结请求。
 */
export interface SnapshotAuthResult {
  /** 获授权为 true；false 时调用方必须放弃覆盖既有提示词。 */
  authorized: boolean;
  /** 稳定原因码（如 `snapshot_id_missing`、`manual_lock_protected`），调用方按码分类，不要解析文案。 */
  reason: string;
}

/**
 * 检查快照是否具备编译授权：`snapshotId`、`planRef.planId`、`profileRef.profileId`、`canonicalHash`
 * 四项都非空才算通过，按此顺序短路返回第一个缺失项的原因码。
 */
export function isSnapshotAuthorized(snapshot: GenerationSnapshot): SnapshotAuthResult {
  if (!snapshot.snapshotId || snapshot.snapshotId.trim().length === 0) {
    return { authorized: false, reason: "snapshot_id_missing" };
  }
  if (!snapshot.planRef?.planId || snapshot.planRef.planId.trim().length === 0) {
    return { authorized: false, reason: "snapshot_plan_ref_missing" };
  }
  if (!snapshot.profileRef?.profileId || snapshot.profileRef.profileId.trim().length === 0) {
    return { authorized: false, reason: "snapshot_profile_ref_missing" };
  }
  if (!snapshot.canonicalHash || snapshot.canonicalHash.trim().length === 0) {
    return { authorized: false, reason: "snapshot_canonical_hash_missing" };
  }
  return { authorized: true, reason: "snapshot_authorized" };
}

// ── 手工锁保护 ──────────────────────────────────────────────────────────

/**
 * 判定提示词是否带手工锁。手工撰写且没被自动化服务覆盖过的文本保留锁状态，
 * 快照编译不得覆盖带锁的手工提示词。
 */
export function hasManualLock(
  prompt: string | null | undefined,
  promptStatus?: string | null,
): boolean {
  // 文本非空且状态是 `manual` 或 `locked` 才算带锁：空文本没有可保护的内容，
  // 状态字段残留不影响放行。
  if (prompt && prompt.trim().length > 0) {
    if (promptStatus === "manual" || promptStatus === "locked") return true;
  }
  return false;
}

/**
 * 判定目标当前状态能否接受快照编译覆盖，判定顺序即上面的分支顺序：
 * 没有既有文本（首次生成）直接放行；有文本且带手工锁一律拒绝；
 * 其余情况原样沿用快照自身的授权结论（未授权时把原因码透传给调用方）。
 */
export function allowSnapshotCompilation(
  snapshotAuth: SnapshotAuthResult,
  existingPrompt: string | null | undefined,
  existingPromptStatus?: string | null,
): SnapshotAuthResult {
  // 首次生成永远放行：没有既有内容可覆盖，快照授权是否有效与本次无关。
  if (!existingPrompt || existingPrompt.trim().length === 0) {
    return { authorized: true, reason: "first_time_generation" };
  }

  // 手工锁挡住任何覆盖，快照编译也不例外。
  if (hasManualLock(existingPrompt, existingPromptStatus)) {
    return { authorized: false, reason: "manual_lock_protected" };
  }

  // 覆盖既有文本必须有快照授权，未授权时把原因码交由调用方处理。
  return snapshotAuth;
}

// ── 改写守卫：拒绝绕过标准提示词服务 ────────────────────────────────────

/**
 * 拒绝一次未授权的提示词改写。这是硬门：任何在标准服务
 * （`enqueueObjectPromptGeneration` / `authorObjectPrompt`）之外写提示词的代码路径都在此被挡下。
 *
 * 唯一例外是走 `GenerationSnapshot` 的 production_v1 编译；不通过时抛
 * {@link PromptEntryPolicyError}（code `unauthorized_rewrite`），`context` 写进 message 供定位调用点。
 */
export function assertUnauthorizedRewrite(allowed: boolean, context: string): void {
  if (!allowed) {
    throw new PromptEntryPolicyError(
      `Unauthorized prompt rewrite attempt: ${context}. Use enqueueObjectPromptGeneration or authorObjectPrompt instead.`,
    );
  }
}

// ── 错误 ────────────────────────────────────────────────────────────────

/** 未授权改写错误；code 固定 `unauthorized_rewrite`，调用方按码分类，不要解析 message 文案。 */
export class PromptEntryPolicyError extends Error {
  readonly code = "unauthorized_rewrite";

  constructor(message: string) {
    super(message);
    this.name = "PromptEntryPolicyError";
  }
}
