/**
 * 生成请求的提交事务与读取投影：一次提交冻结配方、输入、能力快照、解析轨迹与首个尝试。
 *
 * 数据通道：首页/项目会话的提交路由 → {@link createGenerationRequest} → `generationRequests`、
 * `generationRequestInputs`、`generationAttempts`、`generationRequestOutputs`、`generationEvents`；
 * 任务派发走 {@link ensureCreationGenerationTask}，读取走 {@link listGenerationEvents}、
 * {@link listGenerationRequestsForThread} 与 {@link listPrivateGenerationRecords}。
 * 边界：本模块不做 HTTP 鉴权，但每个读入口都按 `userId` + scope 归属校验，越权一律按「不存在」返回。
 * 不变量：
 *   1. 一次提交是一个 SQLite 事务，要么全部冻结写入，要么什么都不写；
 *   2. 事件表是消息流的唯一事实来源，流只是投影，重放不重写历史；重试只追加 attempt 行，不覆盖旧行；
 *   3. 同一请求最多一个 `creation_generation` 任务，判重跨越所有任务状态；
 *   4. 幂等键是「会话 + clientRequestId」，同键但配方 hash 不同报 `idempotency_conflict`。
 * 失败映射：会话/范围问题 → 404/403，`idempotency_conflict` → 409，能力与输入问题 → 422；
 * 因此这里用独立联合类型而不是 `DomainErrorCode`——后者表达不了 409 与 422 的边界（C-005）。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：
 * 本文件是 creation 聚合（请求/输入/尝试/输出/事件）的命令 owner，注释里不得出现调用形态的表写入。
 */
import { createHash } from "node:crypto";
import type { MuvkaDb } from "@muvka/db";
import {
  comfyApiFiles,
  creationScopes,
  creationThreads,
  generationAttempts,
  generationEvents,
  generationRequestInputs,
  generationRequestOutputs,
  generationRequests,
  mediaAssetMemberships,
  mediaAssetVersions,
  tasks,
} from "@muvka/db";
import {
  type GenerationProfileResolution,
  type GenerationProviderAvailabilityInput,
  resolveGenerationProfile,
} from "@muvka/providers";
import type { GenerationCapabilityProfile, GenerationRecipe } from "@muvka/shared";
import { canonicalGenerationRecipe, newId, normalizeGenerationRecipe } from "@muvka/shared";
import type { CreateTaskInput, TaskCenter, TaskRow } from "@muvka/tasks";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import {
  type ModelParameterSpecResolver,
  freezeRecipeModelParameters,
  recipeModelParameterConflicts,
} from "../modelParameterSpecs";
import { type CreationThreadDto, touchThreadOnSubmission } from "./creationThreadCommands.js";

/** 提交与读取的失败联合类型；每个 `kind` 对应一条 HTTP 映射，见文件头。 */
export type GenerationRequestFailure =
  | { ok: false; kind: "thread_not_found" }
  | { ok: false; kind: "thread_deleted" }
  | { ok: false; kind: "scope_forbidden" }
  | { ok: false; kind: "invalid_recipe"; message: string }
  | { ok: false; kind: "idempotency_conflict" }
  | {
      ok: false;
      kind: "capability_conflict";
      conflicts: GenerationProfileResolution & { ok: false };
    }
  | { ok: false; kind: "input_version_missing"; mediaVersionId: string }
  | { ok: false; kind: "input_version_forbidden"; mediaVersionId: string }
  | { ok: false; kind: "workflow_missing"; modelName: string };

/** 冻结在请求上的一个输入媒体版本。 */
export interface FrozenRequestInput {
  mediaVersionId: string;
  /** 输入在配方里的角色，如 `reference`、`edit_target`。 */
  role: string;
  /** 同一角色内的次序，从 0 开始。 */
  ordinal: number;
  /** 展示用标签；缺省为 null。 */
  label?: string;
  /** 冻结时该版本的 `sha256`，用于发现输入版本被替换。 */
  frozenHash: string;
  /** 该输入所属的创建范围 id；跨范围引用时与请求范围不同。 */
  sourceScopeId: string;
}

/** 提交成功的结果：请求、首尝试与线程投影。 */
export interface GenerationRequestOutcome {
  ok: true;
  requestId: string;
  threadId: string;
  scopeId: string;
  /** 提交后的线程投影；重放时是当前线程行（不是提交瞬间的快照）。 */
  thread: CreationThreadDto;
  normalizedRecipe: GenerationRecipe;
  recipeHash: string;
  /** 命中的 provider 画像；重放分支为 null（原值留在请求行里）。 */
  chosenProfile: { providerId: string; modelName: string; profileVersion: string } | null;
  resolverTrace: unknown;
  /** true 表示同 clientRequestId 的幂等重放，本次没有写任何新行。 */
  reused: boolean;
  attemptId: string;
}

/** 提交一次生成的输入；能力画像与 provider 可用性由调用方按当前配置传入。 */
export interface CreateGenerationRequestInput {
  userId: string;
  threadId: string;
  /** 客户端生成的幂等键；与服务端会话 id 一起构成判重键。 */
  clientRequestId: string;
  /** 未规范化的配方；本模块负责规范化与拒绝。 */
  recipe: unknown;
  capabilityProfiles: readonly GenerationCapabilityProfile[];
  availability: readonly GenerationProviderAvailabilityInput[];
  /** 派生请求的血缘；给出时 `operation` 覆盖配方推导出的操作。 */
  lineage?: {
    parentRequestId: string;
    sourceCandidateId: string;
    operation: "variant" | "extend" | "regenerate";
  };
  /**
   * 模型专属参数的规格解析函数，与预检路由同一口径；配方带 `modelParameters` 时必须提供，
   * 缺省按「模型不可见」处理，全部参数键被拒（fail-closed）。
   */
  modelParameterSpecs?: ModelParameterSpecResolver;
}

/** 外层 db 与事务客户端共用的最小写入面：能读、能追加事件。 */
type EventWriter = Pick<MuvkaDb, "select" | "insert">;

/**
 * 追加一条事件，序号按请求单调递增（D-025：`seq` 从 1 开始，靠 `max(seq) + 1` 递增）。
 *
 * 接受事务客户端，调用方可以让事件与自己的更新落在同一个事务里。
 */
export function appendGenerationEvent(
  db: EventWriter,
  requestId: string,
  type: string,
  payload: Record<string, unknown>,
  atMs?: number,
): { id: string; seq: number } {
  const last = db
    .select({ maxSeq: sql<number>`coalesce(max(${generationEvents.seq}), 0)` })
    .from(generationEvents)
    .where(eq(generationEvents.requestId, requestId))
    .get();
  const seq = (last?.maxSeq ?? 0) + 1;
  const id = newId("gev");
  db.insert(generationEvents)
    .values({ id, requestId, seq, type, payload, createdAt: atMs ?? Date.now() })
    .run();
  return { id, seq };
}

/**
 * 读配方里每个输入媒体的时长，单位秒（`mediaAssetVersions.durationMs / 1000`）。
 *
 * 值 `undefined` 表示版本不存在或没有时长——能力解析按「未知」处理，不要当成 0。
 * 同一 mediaVersionId 只查一次。
 */
function loadInputFacts(db: MuvkaDb, recipe: GenerationRecipe): Map<string, number | undefined> {
  const facts = new Map<string, number | undefined>();
  for (const input of recipe.inputs) {
    if (facts.has(input.mediaVersionId)) continue;
    const version = db
      .select({ durationMs: mediaAssetVersions.durationMs })
      .from(mediaAssetVersions)
      .where(eq(mediaAssetVersions.id, input.mediaVersionId))
      .get();
    facts.set(
      input.mediaVersionId,
      version?.durationMs === null || version?.durationMs === undefined
        ? undefined
        : version.durationMs / 1000,
    );
  }
  return facts;
}

/**
 * 提交一次生成：校验会话归属、规范化配方、解析能力画像，然后在单个事务里冻结全部写入。
 *
 * 前置条件：`input.userId` 是当前登录用户；线程必须存在、未软删，且属于该用户的私有范围或该项目。
 * 归属不符一律返回 `thread_not_found` / `thread_deleted`（不区分不存在与无权，避免探测他人会话）。
 * 幂等：同「会话 + clientRequestId」重放且配方 hash 相同 → 返回原请求（`reused: true`，不写新行）；
 * hash 不同 → `idempotency_conflict`。判重在事务内做，避免「检查后再写」的 TOCTOU（C-011）。
 * 副作用：写请求、输入、首尝试与输出占位行，追加 `accepted` 事件；提交成功后更新线程最近提交时间。
 */
export function createGenerationRequest(
  db: MuvkaDb,
  input: CreateGenerationRequestInput,
): GenerationRequestOutcome | GenerationRequestFailure {
  const thread = db
    .select()
    .from(creationThreads)
    .where(eq(creationThreads.id, input.threadId))
    .get();
  if (!thread) return { ok: false, kind: "thread_not_found" };
  if (thread.deletedAt !== 0) return { ok: false, kind: "thread_deleted" };
  const scope = db.select().from(creationScopes).where(eq(creationScopes.id, thread.scopeId)).get();
  if (!scope) return { ok: false, kind: "thread_not_found" };
  if (scope.kind === "private") {
    if (scope.ownerUserId !== input.userId) return { ok: false, kind: "thread_not_found" };
  } else {
    if (!scope.projectId) return { ok: false, kind: "thread_not_found" };
    const project = db.$client
      .prepare("SELECT user_id, deleted_at FROM projects WHERE id = ?")
      .get(scope.projectId) as { user_id: string; deleted_at: number } | undefined;
    if (!project || project.deleted_at !== 0) return { ok: false, kind: "thread_not_found" };
    if (project.user_id !== input.userId) return { ok: false, kind: "thread_not_found" };
  }

  // ── 纯函数段：规范化与能力解析，都不写库 ────────────────────────────────────
  let normalized: GenerationRecipe;
  try {
    normalized = normalizeGenerationRecipe(input.recipe);
  } catch (error) {
    return {
      ok: false,
      kind: "invalid_recipe",
      message: error instanceof Error ? error.message : "recipe invalid",
    };
  }
  // 本部署没有提示词增强的执行 owner：显式 `true` 在建任何行之前就拒掉，
  // 而不是存下来再默默忽略（「看起来有高级参数」的无效控制不留存）。
  if (normalized.controls.promptEnhancement) {
    return {
      ok: false,
      kind: "invalid_recipe",
      message:
        "prompt_enhancement_unsupported: 本部署尚未接入提示词增强 owner，请关闭增强开关后重试",
    };
  }
  const recipeHash = canonicalGenerationRecipe(normalized);

  // ── 能力解析：同样是纯函数 ─────────────────────────────────────────────────
  const inputFacts = [...loadInputFacts(db, normalized).entries()].map(
    ([mediaVersionId, durationSec]) => ({ mediaVersionId, durationSec }),
  );
  const resolution = resolveGenerationProfile({
    recipe: normalized,
    profiles: input.capabilityProfiles,
    availability: input.availability,
    inputFacts,
  });
  if (!resolution.ok) {
    return { ok: false, kind: "capability_conflict", conflicts: resolution };
  }

  // ── 模型专属参数：提交时再校验一次并冻结（D-1204 / D-1205） ────────────────────
  // 预检只是提示，规格可能在预检之后变化；冲突复用能力冲突的失败形状，路由映射成 422。
  const resolveParameterSpecs: ModelParameterSpecResolver =
    input.modelParameterSpecs ?? (() => null);
  const parameterConflicts = recipeModelParameterConflicts(normalized, resolveParameterSpecs);
  if (parameterConflicts.length > 0) {
    return {
      ok: false,
      kind: "capability_conflict",
      conflicts: {
        ok: false,
        normalizedRecipe: normalized,
        conflicts: [
          {
            profileRef: `${resolution.chosen.profile.providerId}:${resolution.chosen.profile.modelName}:${resolution.chosen.profile.profileVersion}`,
            conflicts: parameterConflicts,
          },
        ],
        trace: resolution.trace,
      },
    };
  }
  const appliedParameters = freezeRecipeModelParameters(normalized, resolveParameterSpecs);

  // ── 冻结 workflow 绑定与内容指纹 ──────────────────────────────────────────
  // comfy 画像把 workflow 绑定写在模型名里（`comfyui-<model>:<workflowId>`）。被引用的行必须现在就在：
  // 绑定缺失是有类型的拒绝（让用户重选），绝不静默换一个 workflow 去派发；行内容 hash 一并冻结，
  // 之后 workflow 被重新注册能在调用 provider 之前发现。
  const workflowBinding = freezeWorkflowBinding(db, resolution.chosen.profile.modelName);
  if (!workflowBinding.ok) return workflowBinding;

  // ── 一个事务里冻结全部写入 ────────────────────────────────────────────────
  const timestamp = Date.now();
  const requestId = newId("greq");
  const attemptId = newId("gat");
  try {
    db.transaction((tx) => {
      // 幂等检查放进事务里做，避免「先查后写」的 TOCTOU（C-011）。
      const existing = tx
        .select()
        .from(generationRequests)
        .where(
          and(
            eq(generationRequests.threadId, input.threadId),
            eq(generationRequests.clientRequestId, input.clientRequestId),
          ),
        )
        .get();
      if (existing) {
        if (existing.recipeHash === recipeHash) {
          const attempt = tx
            .select()
            .from(generationAttempts)
            .where(eq(generationAttempts.requestId, existing.id))
            .orderBy(sql`ordinal ASC`)
            .get();
          throw new IdempotencySignal({
            ok: true,
            requestId: existing.id,
            threadId: existing.threadId,
            scopeId: existing.scopeId,
            thread: {
              id: thread.id,
              scopeId: thread.scopeId,
              scopeKind: scope.kind === "project" ? "project" : "private",
              projectId: scope.projectId,
              title: thread.title,
              titleSource: thread.titleSource === "user" ? "user" : "auto",
              forkedFromThreadId: thread.forkedFromThreadId,
              favorite: thread.favorite,
              deletedAt: thread.deletedAt,
              lastSubmittedAt: thread.lastSubmittedAt,
              createdAt: thread.createdAt,
              updatedAt: thread.updatedAt,
            },
            normalizedRecipe: existing.recipe as GenerationRecipe,
            recipeHash: existing.recipeHash,
            chosenProfile: null,
            resolverTrace: existing.resolverTrace,
            reused: true,
            attemptId: attempt?.id ?? "",
          });
        }
        throw new IdempotencySignal({ ok: false, kind: "idempotency_conflict" });
      }

      // 用户没指定 seed 时在这里生成一个并冻结进存储配方：这个请求的每次重跑都用同一个采样种子。
      // 上面的幂等 hash 只按提交时的输入计算，所以网络重放会复用（不会因为 seed 不同报 409）。
      const storedRecipe: GenerationRecipe =
        normalized.controls.seed === undefined
          ? {
              ...normalized,
              controls: {
                ...normalized.controls,
                seed: Math.floor(Math.random() * 4_294_967_296),
              },
            }
          : normalized;

      tx.insert(generationRequests)
        .values({
          id: requestId,
          scopeId: scope.id,
          threadId: thread.id,
          clientRequestId: input.clientRequestId,
          modality: normalized.modality,
          operation: input.lineage?.operation ?? operationForRecipe(normalized),
          parentRequestId: input.lineage?.parentRequestId ?? null,
          sourceCandidateId: input.lineage?.sourceCandidateId ?? null,
          state: "accepted",
          promptText: normalized.prompt.text,
          promptNegative: normalized.prompt.negative ?? null,
          recipe: storedRecipe as unknown as Record<string, unknown>,
          recipeHash,
          capabilitySnapshot: {
            profileVersion: resolution.chosen.profile.profileVersion,
            profileId: resolution.chosen.profile.profileVersion,
            profilesOffered: input.capabilityProfiles.map((profile) => ({
              providerId: profile.providerId,
              modelName: profile.modelName,
              profileVersion: profile.profileVersion,
            })),
          },
          resolverTrace: resolution.trace as unknown as Record<string, unknown>,
          createdAt: timestamp,
          updatedAt: timestamp,
        })
        .run();

      for (const recipeInput of normalized.inputs) {
        const version = tx
          .select()
          .from(mediaAssetVersions)
          .where(eq(mediaAssetVersions.id, recipeInput.mediaVersionId))
          .get();
        if (!version) {
          throw new InputVersionError("input_version_missing", recipeInput.mediaVersionId);
        }
        // 版本复用允许两种情况：属于用户自己，或在当前范围里有 active membership（跨范围引用）。
        const owned = version.ownerUserId === input.userId;
        const member = tx
          .select({ id: mediaAssetMemberships.id })
          .from(mediaAssetMemberships)
          .where(
            and(
              eq(mediaAssetMemberships.scopeId, scope.id),
              eq(mediaAssetMemberships.mediaVersionId, version.id),
              eq(mediaAssetMemberships.state, "active"),
            ),
          )
          .get();
        if (!owned && !member) {
          throw new InputVersionError("input_version_forbidden", version.id);
        }
        tx.insert(generationRequestInputs)
          .values({
            id: newId("gri"),
            requestId,
            mediaVersionId: version.id,
            role: recipeInput.role,
            ordinal: recipeInput.ordinal,
            label: recipeInput.label ?? null,
            frozenHash: version.sha256,
            sourceScopeId: recipeInput.sourceScopeId ?? scope.id,
            createdAt: timestamp,
          })
          .run();
      }

      tx.insert(generationAttempts)
        .values({
          id: attemptId,
          requestId,
          ordinal: 0,
          state: "created",
          providerId: resolution.chosen.profile.providerId,
          profileId: resolution.chosen.profile.profileVersion,
          profileVersion: 1,
          wireSummary: {
            modelName: resolution.chosen.profile.modelName,
            channel: resolution.chosen.profile.channel,
            responseContract: resolution.chosen.profile.responseContract,
            // 冻结的模型专属参数：按 key 排序，空列表不写键，旧 attempt 的形状不变。
            ...(appliedParameters.length > 0 ? { modelParameters: appliedParameters } : {}),
            // 冻结的 workflow 绑定：派发前先核对这个 hash，绝不回退到别的 workflow 行。
            ...(workflowBinding.workflowId
              ? {
                  workflowId: workflowBinding.workflowId,
                  workflowHash: workflowBinding.workflowHash,
                }
              : {}),
          },
          createdAt: timestamp,
          updatedAt: timestamp,
        })
        .run();

      // 首尝试预期产出的占位行：图片按配方里的张数，视频按生成数量（旧配方没有 count，按 1 条）。
      const expectedOutputs =
        normalized.modality === "image"
          ? (normalized.output.image?.count ?? 1)
          : (normalized.output.video?.count ?? 1);
      for (let ordinal = 0; ordinal < expectedOutputs; ordinal++) {
        tx.insert(generationRequestOutputs)
          .values({
            id: newId("gout"),
            requestId,
            attemptId,
            ordinal,
            mediaKind: normalized.modality === "image" ? "image" : "video",
            createdAt: timestamp,
            updatedAt: timestamp,
          })
          .run();
      }

      // 事件与占位行写在同一个事务里：这里必须传 tx，经外层 db 写会让事件逃出事务，
      // 回滚时留下没有请求行的孤儿事件（对照 mediaVersionCommands 的同款写法）。
      appendGenerationEvent(
        tx,
        requestId,
        "accepted",
        {
          clientRequestId: input.clientRequestId,
          providerId: resolution.chosen.profile.providerId,
          modelName: resolution.chosen.profile.modelName,
        },
        timestamp,
      );
    });
  } catch (error) {
    if (error instanceof InputVersionError) {
      return { ok: false, kind: error.kind, mediaVersionId: error.versionId };
    }
    if (error instanceof IdempotencySignal) {
      return error.result;
    }
    throw error;
  }

  touchThreadOnSubmission(db, thread.id, normalized.prompt.text, timestamp);
  return {
    ok: true,
    requestId,
    threadId: thread.id,
    scopeId: scope.id,
    thread: {
      id: thread.id,
      scopeId: thread.scopeId,
      scopeKind: scope.kind === "project" ? "project" : "private",
      projectId: scope.projectId,
      title: thread.title,
      titleSource: thread.titleSource === "user" ? "user" : "auto",
      forkedFromThreadId: thread.forkedFromThreadId,
      favorite: thread.favorite,
      deletedAt: thread.deletedAt,
      lastSubmittedAt: timestamp,
      createdAt: thread.createdAt,
      updatedAt: timestamp,
    },
    normalizedRecipe: normalized,
    recipeHash,
    chosenProfile: {
      providerId: resolution.chosen.profile.providerId,
      modelName: resolution.chosen.profile.modelName,
      profileVersion: resolution.chosen.profile.profileVersion,
    },
    resolverTrace: resolution.trace,
    reused: false,
    attemptId,
  };
}

/**
 * 事务内抛出的幂等信号：命中重放或冲突时用它跳出事务，外层 catch 直接返回结果，
 * 从而保证这次提交不写入任何新行（事务因异常回滚）。
 */
class IdempotencySignal extends Error {
  constructor(public readonly result: GenerationRequestOutcome | GenerationRequestFailure) {
    super("idempotency");
    this.name = "IdempotencySignal";
  }
}

/** 事务内抛出的输入版本错误：版本找不到或不属于用户/范围，外层转成对应的 `kind` 返回。 */
class InputVersionError extends Error {
  /** `kind` 决定外层返回 `input_version_missing` 还是 `input_version_forbidden`。 */
  constructor(
    public readonly kind: "input_version_missing" | "input_version_forbidden",
    public readonly versionId: string,
  ) {
    super(`${kind}: ${versionId}`);
  }
}

/** 把配方模式映射成请求的 `operation` 列；没有血缘时用它，血缘里的操作优先。 */
function operationForRecipe(recipe: GenerationRecipe): string {
  if (recipe.mode === "edit") return "edit";
  if (recipe.mode === "extend") return "extend";
  if (recipe.mode === "regenerate") return "regenerate";
  return "generate";
}

/** comfy 模型名里的 workflow 绑定格式：`comfyui-<model>:<workflowId>`。 */
const COMFY_MODEL_WORKFLOW_RE = /^(comfyui-[a-z0-9-]+):(.+)$/;

/**
 * comfy 模型名里钉住的 workflow id；非 comfy 画像或没有钉 id 时返回 null。
 *
 * 目录、预检与提交冻结共用这一个解析（同一个绑定格式），别处不要再写正则。
 */
export function pinnedComfyWorkflowId(modelName: string): string | null {
  const parsed = COMFY_MODEL_WORKFLOW_RE.exec(modelName);
  if (!parsed || !parsed[2]) return null;
  return parsed[2];
}

/** 模型名钉住的 workflow 行现在是否还在库里；无绑定的画像恒为 true。 */
export function comfyWorkflowRowExists(db: MuvkaDb, modelName: string): boolean {
  const workflowId = pinnedComfyWorkflowId(modelName);
  if (!workflowId) return true;
  return Boolean(
    db
      .select({ id: comfyApiFiles.id })
      .from(comfyApiFiles)
      .where(eq(comfyApiFiles.id, workflowId))
      .get(),
  );
}

/**
 * 解析 comfy 画像绑定的 workflow，并对内容取 hash 写进冻结的 wireSummary；非 comfy 画像不绑定。
 *
 * 模型名里钉了 workflow id 但仓库里没有这一行时返回 `workflow_missing`——调用方让用户重选，
 * 提交绝不静默改绑别的 workflow。
 */
function freezeWorkflowBinding(
  db: MuvkaDb,
  chosenModelName: string,
):
  | { ok: true; workflowId: string | null; workflowHash: string | null }
  | { ok: false; kind: "workflow_missing"; modelName: string } {
  const workflowId = pinnedComfyWorkflowId(chosenModelName);
  if (!workflowId) return { ok: true, workflowId: null, workflowHash: null };
  const row = db
    .select({ json: comfyApiFiles.json })
    .from(comfyApiFiles)
    .where(eq(comfyApiFiles.id, workflowId))
    .get();
  if (!row) return { ok: false, kind: "workflow_missing", modelName: chosenModelName };
  return {
    ok: true,
    workflowId,
    workflowHash: createHash("sha256").update(row.json).digest("hex"),
  };
}

// ── 持久提交 owner：请求/尝试 → 任务交接 ──────────────────────────────────

/** 派生操作：变体、延长、重生成。 */
export type DeriveOperation = "variant" | "extend" | "regenerate";

/** 按请求 id 找已建的 `creation_generation` 任务；找不到返回 `undefined`。 */
function findCreationGenerationTask(db: MuvkaDb, requestId: string): TaskRow | undefined {
  return db
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.type, "creation_generation"),
        // `relatedObject` 是任务到对象的绑定，从冻结的请求写入；payload.requestId 是同一值的镜像，供 worker 消费。
        sql`json_extract(${tasks.relatedObject}, '$.id') = ${requestId}`,
      ),
    )
    .get();
}

/**
 * 一个冻结的生成请求最多一个任务，永远如此（C-005 幂等）。
 *
 * 只用 `createOrReuseActive` 不够：它只匹配 pending/running 的行，所以当首个任务已经终态、
 * 重放才落地时，会为同一个请求再排一个要花钱的 provider 任务。因此这里先查全部任务状态；
 * 后面的 `createOrReuseActive` 事务补上崩溃窗口（请求事务已提交、任务创建没跑）并挡住并发重放的竞态。
 * 普通提交与派生请求都走这一个 owner，没有第二条派发路径。
 */
export function ensureCreationGenerationTask(
  db: MuvkaDb,
  taskCenter: TaskCenter,
  requestId: string,
  taskInput: CreateTaskInput,
): TaskRow {
  const existing = findCreationGenerationTask(db, requestId);
  if (existing) return existing;
  return taskCenter.createOrReuseActive(taskInput).task;
}

// ── 派生配方：在冻结源上表达真实操作语义 ──────────────────────────────────

/** 派生源用的存储版本摘要（候选底层的媒体版本）。 */
export interface DerivedRecipeSourceVersion {
  id: string;
  sha256: string;
  mediaKind: string;
}

/** 构建派生配方的输入。 */
export type BuildDerivedRecipeInput = {
  sourceRecipe: GenerationRecipe;
  operation: DeriveOperation;
  /** 源候选背后的存储版本；没有版本时为 null。 */
  sourceVersion: DerivedRecipeSourceVersion | null;
  overrides?: Record<string, unknown>;
};

/**
 * 为一次血缘操作构建派生配方，返回候选配方 JSON——仍由 {@link createGenerationRequest} 规范化并冻结，
 * 所以能力解析依旧是「这个操作能不能在这里执行」的唯一闸门。
 *
 * 语义：`variant` = 源配方换新种子重采样，再叠加调用方 overrides；`regenerate` = 源配方换新种子重采样、
 * 不带 overrides；`extend` = 把源候选作为 `edit_target` 接上。种子一律丢弃，由提交 owner 在执行时生成并冻结。
 * 保留的输入（参考图、首帧）走普通冻结输入管道重新进入 provider 载荷。部署能力不支持的形态
 * （extend，以及 profile 不接受的源媒体条件）会解析成 `capability_conflict`——有解释、不写行的拒绝，
 * 绝不会伪装成一次普通生成。
 */
export function buildDerivedRecipe(input: BuildDerivedRecipeInput): Record<string, unknown> {
  const { sourceRecipe, operation, sourceVersion, overrides } = input;
  const reSampled = {
    ...sourceRecipe,
    controls: { ...sourceRecipe.controls, seed: undefined },
  } as Record<string, unknown>;
  if (operation === "extend") {
    if (!sourceVersion) {
      // extend 需要有东西可延长；没有存储版本就没有可接的 edit target。
      throw new DeriveRecipeError("source_media_missing");
    }
    return {
      ...reSampled,
      mode: "extend",
      inputs: [
        {
          mediaVersionId: sourceVersion.id,
          role: "edit_target",
          ordinal: 0,
          frozenHash: sourceVersion.sha256,
        },
      ],
    };
  }
  if (operation === "variant" && overrides && Object.keys(overrides).length > 0) {
    return { ...reSampled, ...overrides };
  }
  return reSampled;
}

/** 给定的源无法构建派生配方时抛出；目前只有「源媒体版本缺失」一种。 */
export class DeriveRecipeError extends Error {
  constructor(public readonly kind: "source_media_missing") {
    super(kind);
    this.name = "DeriveRecipeError";
  }
}

// ── 读取路径：流 API 与时间线用 ───────────────────────────────────────────

/** 读取一条请求时返回的完整投影：请求行 + 全部尝试 + 全部输出。 */
export interface GenerationRequestReadModel {
  ok: true;
  request: typeof generationRequests.$inferSelect;
  attempts: (typeof generationAttempts.$inferSelect)[];
  outputs: (typeof generationRequestOutputs.$inferSelect)[];
}

/** 带归属校验的请求读取；他人的请求一律按 `thread_not_found` 返回。 */
export function getGenerationRequestForUser(
  db: MuvkaDb,
  userId: string,
  requestId: string,
): GenerationRequestReadModel | GenerationRequestFailure {
  const request = db
    .select()
    .from(generationRequests)
    .where(eq(generationRequests.id, requestId))
    .get();
  if (!request) return { ok: false, kind: "thread_not_found" };
  const scope = db
    .select()
    .from(creationScopes)
    .where(eq(creationScopes.id, request.scopeId))
    .get();
  if (!scope) return { ok: false, kind: "thread_not_found" };
  if (scope.kind === "private") {
    if (scope.ownerUserId !== userId) return { ok: false, kind: "thread_not_found" };
  } else {
    if (!scope.projectId) return { ok: false, kind: "thread_not_found" };
    const project = db.$client
      .prepare("SELECT user_id, deleted_at FROM projects WHERE id = ?")
      .get(scope.projectId) as { user_id: string; deleted_at: number } | undefined;
    if (!project || project.deleted_at !== 0) return { ok: false, kind: "thread_not_found" };
    if (project.user_id !== userId) return { ok: false, kind: "thread_not_found" };
  }
  const attempts = db
    .select()
    .from(generationAttempts)
    .where(eq(generationAttempts.requestId, requestId))
    .orderBy(sql`ordinal ASC`)
    .all();
  const outputs = db
    .select()
    .from(generationRequestOutputs)
    .where(eq(generationRequestOutputs.requestId, requestId))
    .orderBy(sql`ordinal ASC`)
    .all();
  return { ok: true, request, attempts, outputs };
}

/** 事件投影行；`seq` 在请求内单调递增，前端按它断点续传。 */
export interface GenerationEventRow {
  id: string;
  seq: number;
  type: string;
  payload: Record<string, unknown>;
  /** 写入时刻，epoch ms。 */
  createdAt: number;
}

/** 事件投影，支持 `Last-Event-ID` 续传：只返回 `seq` 严格大于 `afterSeq` 的行；`limit` 夹在 1～500。 */
export function listGenerationEvents(
  db: MuvkaDb,
  userId: string,
  requestId: string,
  afterSeq = 0,
  limit = 200,
): { ok: true; events: GenerationEventRow[] } | GenerationRequestFailure {
  const access = getGenerationRequestForUser(db, userId, requestId);
  if (!access.ok) return access;
  const rows = db
    .select({
      id: generationEvents.id,
      seq: generationEvents.seq,
      type: generationEvents.type,
      payload: generationEvents.payload,
      createdAt: generationEvents.createdAt,
    })
    .from(generationEvents)
    .where(and(eq(generationEvents.requestId, requestId), gt(generationEvents.seq, afterSeq)))
    .orderBy(sql`seq ASC`)
    .limit(Math.min(Math.max(limit, 1), 500))
    .all();
  return { ok: true, events: rows };
}

// ── 时间线读取：一个会话的请求，游标分页 ──────────────────────────────────

/** 输出行的对外投影；尺寸与时长来自关联的媒体版本，没有版本时为 null。 */
export interface GenerationRequestOutputDto {
  id: string;
  requestId: string;
  /** 同一尝试内的输出次序，从 0 开始。 */
  ordinal: number;
  state: string;
  /** 远端是否自带音轨。 */
  hasNativeAudio: boolean;
  /** 结果是否在尝试结束后才补回来的。 */
  lateResult: boolean;
  mediaVersionId: string | null;
  errorReason: string | null;
  /** 像素宽高；媒体版本没有尺寸信息时为 null。 */
  width: number | null;
  height: number | null;
  /** 时长，单位 ms。 */
  durationMs: number | null;
  mediaKind: string | null;
}

/** 时间线卡片的请求摘要：只带渲染需要的字段。 */
export interface GenerationRequestSummaryDto {
  id: string;
  state: string;
  modality: string;
  promptText: string;
  /** 提交时刻，epoch ms。 */
  createdAt: number;
  parentRequestId: string | null;
  operation: string | null;
  /**
   * 配方里冻结的画幅（`output.video.aspect` / `output.image.aspect`，2026-09-25）。
   *
   * `null` 有三种情况：遗留或形状不对的存储配方、视频选了 `"adaptive"`（不承诺固定画幅）、
   * 以及字段缺失。这是输出还没有像素尺寸之前唯一可用的画幅信号——生成中的候选占位能按它摆成
   * 请求的横竖方向，而不是不管请求什么都默认竖屏。
   */
  aspect: string | null;
  outputs: GenerationRequestOutputDto[];
}

/** 从存储的配方行里读出冻结画幅；JSON 形状不对不抛错，返回 null。 */
function aspectFromStoredRecipe(recipe: unknown): string | null {
  if (!recipe || typeof recipe !== "object") return null;
  const output = (recipe as { output?: unknown }).output;
  if (!output || typeof output !== "object") return null;
  const modality = (recipe as { modality?: unknown }).modality;
  const branch =
    modality === "image"
      ? (output as { image?: unknown }).image
      : modality === "video"
        ? (output as { video?: unknown }).video
        : null;
  if (!branch || typeof branch !== "object") return null;
  const aspect = (branch as { aspect?: unknown }).aspect;
  return typeof aspect === "string" && aspect !== "adaptive" ? aspect : null;
}

/** 一页请求列表；`nextCursor` 为 null 表示没有下一页。 */
export interface GenerationRequestListPage {
  items: GenerationRequestSummaryDto[];
  nextCursor: string | null;
}

/**
 * 一页请求的全部输出行，左连媒体版本取宽高与时长——时间线卡片靠这些字段直接渲染候选，
 * 不必每个输出再请求一次。
 */
function outputsByRequestId(
  db: MuvkaDb,
  requestIds: readonly string[],
): Map<string, GenerationRequestOutputDto[]> {
  const byRequest = new Map<string, GenerationRequestOutputDto[]>();
  if (requestIds.length === 0) return byRequest;
  const rows = db
    .select({
      id: generationRequestOutputs.id,
      requestId: generationRequestOutputs.requestId,
      ordinal: generationRequestOutputs.ordinal,
      state: generationRequestOutputs.state,
      hasNativeAudio: generationRequestOutputs.hasNativeAudio,
      lateResult: generationRequestOutputs.lateResult,
      mediaVersionId: generationRequestOutputs.mediaVersionId,
      errorReason: generationRequestOutputs.errorReason,
      mediaKind: generationRequestOutputs.mediaKind,
      width: mediaAssetVersions.width,
      height: mediaAssetVersions.height,
      durationMs: mediaAssetVersions.durationMs,
    })
    .from(generationRequestOutputs)
    .leftJoin(
      mediaAssetVersions,
      eq(mediaAssetVersions.id, generationRequestOutputs.mediaVersionId),
    )
    .where(inArray(generationRequestOutputs.requestId, [...requestIds]))
    .orderBy(generationRequestOutputs.ordinal)
    .all();
  for (const row of rows) {
    const list = byRequest.get(row.requestId) ?? [];
    list.push(row);
    byRequest.set(row.requestId, list);
  }
  return byRequest;
}

/**
 * 解析请求游标，格式是 `<createdAt>:<id>`（时间戳与 id 用第一个冒号分隔）。
 *
 * 形状不对、时间戳不是安全非负整数或 id 为空都返回 null，调用方按非法游标拒绝。
 */
function decodeRequestCursor(cursor: string): { createdAt: number; id: string } | null {
  const separator = cursor.indexOf(":");
  if (separator <= 0) return null;
  const createdAt = Number(cursor.slice(0, separator));
  const id = cursor.slice(separator + 1);
  if (!Number.isSafeInteger(createdAt) || createdAt < 0 || !id) return null;
  return { createdAt, id };
}

/**
 * 列出某个会话的请求，按提交时间与 id 倒序，游标稳定（默认 40 条/页，上限 50）。
 *
 * 归属校验走 {@link getGenerationThreadAccess}，他人的会话按不存在返回。
 * 游标是「上一页最后一行」的 `<createdAt>:<id>`；过滤条件是与 id 组成复合比较，
 * 避免同一毫秒多行时漏掉或重复。
 */
export function listGenerationRequestsForThread(
  db: MuvkaDb,
  userId: string,
  threadId: string,
  input: { cursor?: string; limit?: number } = {},
): { ok: true; page: GenerationRequestListPage } | GenerationRequestFailure {
  const access = getGenerationThreadAccess(db, userId, threadId);
  if (!access.ok) return access;
  const limit = Math.min(Math.max(input.limit ?? 40, 1), 50);
  const conditions = [eq(generationRequests.threadId, threadId)];
  if (input.cursor) {
    const decoded = decodeRequestCursor(input.cursor);
    if (!decoded) {
      return { ok: false, kind: "invalid_recipe", message: "非法请求游标" };
    }
    conditions.push(
      sql`(${generationRequests.createdAt} < ${decoded.createdAt} OR (${generationRequests.createdAt} = ${decoded.createdAt} AND ${generationRequests.id} < ${decoded.id}))`,
    );
  }
  const rows = db
    .select({
      id: generationRequests.id,
      state: generationRequests.state,
      modality: generationRequests.modality,
      promptText: generationRequests.promptText,
      createdAt: generationRequests.createdAt,
      parentRequestId: generationRequests.parentRequestId,
      operation: generationRequests.operation,
      recipe: generationRequests.recipe,
    })
    .from(generationRequests)
    .where(and(...conditions))
    .orderBy(sql`${generationRequests.createdAt} DESC, ${generationRequests.id} DESC`)
    .limit(limit + 1)
    .all();
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  // 候选输出（状态、错误原因与媒体版本的宽高时长）也要带上：否则时间线只能显示请求自己的状态标签，
  // 永远看不到真正生成出来的结果。
  const outputs = outputsByRequestId(
    db,
    pageRows.map((row) => row.id),
  );
  const page: GenerationRequestSummaryDto[] = pageRows.map((row) => {
    const { recipe, ...rest } = row;
    return {
      ...rest,
      aspect: aspectFromStoredRecipe(recipe),
      outputs: outputs.get(row.id) ?? [],
    };
  });
  const last = page[page.length - 1];
  return {
    ok: true,
    page: {
      items: page,
      nextCursor: hasMore && last ? `${last.createdAt}:${last.id}` : null,
    },
  };
}

/**
 * 判断用户能否访问某个会话：私有范围看 owner，项目范围看项目未删且 `user_id` 匹配。
 *
 * 任一条件不满足都返回 `thread_not_found`（不区分「不存在」与「无权」，避免探测他人会话）。
 */
function getGenerationThreadAccess(
  db: MuvkaDb,
  userId: string,
  threadId: string,
): { ok: true } | GenerationRequestFailure {
  const thread = db.select().from(creationThreads).where(eq(creationThreads.id, threadId)).get();
  if (!thread || thread.deletedAt !== 0) return { ok: false, kind: "thread_not_found" };
  const scope = db.select().from(creationScopes).where(eq(creationScopes.id, thread.scopeId)).get();
  if (!scope) return { ok: false, kind: "thread_not_found" };
  if (scope.kind === "private") {
    if (scope.ownerUserId !== userId) return { ok: false, kind: "thread_not_found" };
    return { ok: true };
  }
  if (!scope.projectId) return { ok: false, kind: "thread_not_found" };
  const project = db.$client
    .prepare("SELECT user_id, deleted_at FROM projects WHERE id = ?")
    .get(scope.projectId) as { user_id: string; deleted_at: number } | undefined;
  if (!project || project.deleted_at !== 0) return { ok: false, kind: "thread_not_found" };
  if (project.user_id !== userId) return { ok: false, kind: "thread_not_found" };
  return { ok: true };
}

// ── 私有空间记录（我的空间 · 记录，2026-09-24） ────────────────────────────

/** 记录页的状态筛选；`all` 不筛，其余按 {@link RECORD_STATES} 展开成状态集合。 */
export type GenerationRecordStatus = "all" | "active" | "succeeded" | "failed";

/** 筛选值到请求状态的映射；`active` 含排队与执行中，`failed` 含用户取消。 */
const RECORD_STATES: Record<Exclude<GenerationRecordStatus, "all">, string[]> = {
  active: ["draft", "accepted", "queued", "running"],
  succeeded: ["succeeded", "partially_succeeded"],
  failed: ["failed", "cancelled"],
};

/** 记录页的条目：在请求摘要上补会话 id 与标题。 */
export interface GenerationRecordDto extends GenerationRequestSummaryDto {
  threadId: string;
  threadTitle: string;
}

/** 记录页；`nextCursor` 为 null 表示没有下一页。 */
export interface GenerationRecordPage {
  items: GenerationRecordDto[];
  nextCursor: string | null;
}

/**
 * 列出一个用户私有创建空间的全部生成，新的在前——记录页用。
 *
 * 归属来自私有范围行（owner 是调用方）；已软删的会话不出现。游标格式与输出关联同 {@link listGenerationRequestsForThread}。
 * 没有私有范围时按空页返回（不是错误）。
 */
export function listPrivateGenerationRecords(
  db: MuvkaDb,
  userId: string,
  input: { status?: GenerationRecordStatus; query?: string; cursor?: string; limit?: number } = {},
): { ok: true; page: GenerationRecordPage } | GenerationRequestFailure {
  const limit = Math.min(Math.max(input.limit ?? 30, 1), 50);
  const scope = db
    .select({ id: creationScopes.id })
    .from(creationScopes)
    .where(and(eq(creationScopes.kind, "private"), eq(creationScopes.ownerUserId, userId)))
    .get();
  if (!scope) return { ok: true, page: { items: [], nextCursor: null } };
  const conditions = [eq(generationRequests.scopeId, scope.id), eq(creationThreads.deletedAt, 0)];
  const status = input.status ?? "all";
  if (status !== "all") conditions.push(inArray(generationRequests.state, RECORD_STATES[status]));
  const query = input.query?.trim();
  if (query) {
    // `!` 用来转义用户输入的 LIKE 通配符（直接用反斜杠的话，经模板参数到 SQLite 会变成两个）。
    const like = `%${query.replace(/[!%_]/g, (char) => `!${char}`)}%`;
    conditions.push(
      sql`(${generationRequests.promptText} LIKE ${like} ESCAPE '!' OR ${creationThreads.title} LIKE ${like} ESCAPE '!')`,
    );
  }
  if (input.cursor) {
    const decoded = decodeRequestCursor(input.cursor);
    if (!decoded) return { ok: false, kind: "invalid_recipe", message: "非法请求游标" };
    conditions.push(
      sql`(${generationRequests.createdAt} < ${decoded.createdAt} OR (${generationRequests.createdAt} = ${decoded.createdAt} AND ${generationRequests.id} < ${decoded.id}))`,
    );
  }
  const rows = db
    .select({
      id: generationRequests.id,
      state: generationRequests.state,
      modality: generationRequests.modality,
      promptText: generationRequests.promptText,
      createdAt: generationRequests.createdAt,
      parentRequestId: generationRequests.parentRequestId,
      operation: generationRequests.operation,
      threadId: generationRequests.threadId,
      threadTitle: creationThreads.title,
      recipe: generationRequests.recipe,
    })
    .from(generationRequests)
    .innerJoin(creationThreads, eq(creationThreads.id, generationRequests.threadId))
    .where(and(...conditions))
    .orderBy(sql`${generationRequests.createdAt} DESC, ${generationRequests.id} DESC`)
    .limit(limit + 1)
    .all();
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const outputs = outputsByRequestId(
    db,
    pageRows.map((row) => row.id),
  );
  const items: GenerationRecordDto[] = pageRows.map((row) => {
    const { recipe, ...rest } = row;
    return {
      ...rest,
      aspect: aspectFromStoredRecipe(recipe),
      outputs: outputs.get(row.id) ?? [],
    };
  });
  const last = items[items.length - 1];
  return {
    ok: true,
    page: { items, nextCursor: hasMore && last ? `${last.createdAt}:${last.id}` : null },
  };
}
