/**
 * 规范化 RUN 操作的执行入口（E-06）：把一条 `production_operation` 任务路由到对应的服务端口。
 *
 * 词表：持久化的操作类型来自 RUN，用 snake_case（`prepare_materials` 等）；各服务的端口保留
 * 模块自有的 camelCase 名字（`prepareMaterials` 等）。本文件是这两套词表的唯一翻译点，
 * 别处不要自行转换。
 * 边界：只做路由与快照拼装，不排队、不判重、不写业务表；执行成功后的提交由调用方
 * （`runProductionOperationTask`）走完成 owner 落库。
 */

import { stat } from "node:fs/promises";
import { type MarkArtLandDb, productionOperations } from "@markartland/db";
import {
  type ArtifactRef,
  ArtifactRefSchema,
  type BudgetView,
  type CapabilityProfile,
  type CreativePlan,
  type GeneratedMedia,
  type GenerationSnapshot,
  GenerationSnapshotSchema,
  type MaterialManifest,
  type OperationRecord,
  type OperationType,
  type ProductionResult,
  type ProductionServices,
  type QualityEvidence,
  productionError,
  productionOk,
} from "@markartland/shared";
import { eq } from "drizzle-orm";
import { getProductionOperationOutputs, productionRuns } from "./dataObjects/productionRunCommands";
import type { PlannedTimeline } from "./productionTimeline";
import {
  type ProductionExecutionSnapshot,
  resolveProductionExecutionProfile,
} from "./productionWorkerServices";

/** 一条操作执行完后的产出。 */
export interface OperationResult {
  outputs: Record<string, unknown>;
  /** 建议的后续操作类型；入队归 reconcile 管，这里只是展示提示。 */
  nextOperations?: OperationType[];
}

/**
 * 从操作键里取第 3 段（操作类型）。
 * 操作键必须是 5 段式，段数不对返回 `null`，不猜测。
 */
export function parseOperationTypeFromKey(operationKey: string): string | null {
  const parts = operationKey.split("::");
  if (parts.length !== 5) return null;
  const value = parts[2]?.trim();
  return value || null;
}

/** 操作键的五个组成部分，键格式是 `runId::planRevision::operationType::targetId::inputHash`。 */
export interface OperationKeyParts {
  runId: string;
  /** 计划修订号，非负整数；修订号变了就是另一次操作。 */
  planRevision: number;
  operationType: string;
  /** 目标 id，按操作类型含义不同（分组 id、交付物 id 等）。 */
  targetId: string;
  /** 输入指纹；输入变了要产生新的操作键，避免复用旧结果。 */
  inputHash: string;
}

/** 解析操作键；段数不是 5、`planRevision` 不是非负整数、或其余四段有空值时返回 `null`。 */
export function parseOperationKey(operationKey: string): OperationKeyParts | null {
  const parts = operationKey.split("::");
  if (parts.length !== 5) return null;
  const planRevision = Number(parts[1]);
  if (
    !parts[0] ||
    !parts[2] ||
    !parts[3] ||
    !parts[4] ||
    !Number.isInteger(planRevision) ||
    planRevision < 0
  )
    return null;
  return {
    runId: parts[0],
    planRevision,
    operationType: parts[2],
    targetId: parts[3],
    inputHash: parts[4],
  };
}

/** 当前由 RUN 调度的六个规范化操作类型，顺序与执行顺序一致。 */
const CANONICAL_OPERATION_TYPES: readonly OperationType[] = [
  "prepare_materials",
  "generate_media",
  "assess_quality",
  "repair_media",
  "compose_timeline",
  "deliver_artifact",
];

/** 升级后旧行仍可能留在库里。它们是只读别名，RUN 的对账不再产出这些类型。 */
const LEGACY_OPERATION_ALIASES = {
  planSkillRunner: "planSkillRunner",
  commitPlan: "commitPlan",
  prepareMaterials: "prepareMaterials",
  compileRequest: "compileRequest",
  submitGeneration: "submitGeneration",
  assessQuality: "assessQuality",
  planRepair: "planRepair",
  renderTimeline: "renderTimeline",
} as const;
type LegacyOperationType = keyof typeof LEGACY_OPERATION_ALIASES;

/** 判断操作类型是否可执行：规范化的六个与旧别名都算。 */
export function isProductionOperation(
  operationType: string,
): operationType is OperationType | LegacyOperationType {
  return (
    (CANONICAL_OPERATION_TYPES as readonly string[]).includes(operationType) ||
    operationType in LEGACY_OPERATION_ALIASES
  );
}

/**
 * 取操作记录上挂的运行时快照字段。
 * `snapshot` 不是 DB 行的字段，是 `runProductionOperationTask` 解析冻结快照后附在记录上的；
 * 不是对象时按空对象处理，让各 handler 走自己的「缺快照」失败分支。
 */
function snapshotOf(operation: OperationRecord): ProductionExecutionSnapshot {
  const value = (operation as OperationRecord & { snapshot?: unknown }).snapshot;
  return value && typeof value === "object" ? (value as ProductionExecutionSnapshot) : {};
}

/**
 * 定出这次执行用的计划引用：快照里的 `planRef` 字段合法（`planId` 是字符串、`revision` 是整数）
 * 就用它，否则用操作键的前两段兜底。
 */
function planRefFromParts(parts: OperationKeyParts, snapshot: ProductionExecutionSnapshot) {
  const ref = snapshot.planRef;
  return ref && typeof ref.planId === "string" && Number.isInteger(ref.revision)
    ? ref
    : { planId: parts.runId, revision: parts.planRevision };
}

// ── 执行快照组装 ─────────────────────────────────────────────────────────────────

/** 某个上游阶段「最近一次成功尝试」的类型化产出；没有成功记录时返回 `null`。 */
function succeededUpstreamOutputs(
  db: MarkArtLandDb,
  parts: OperationKeyParts,
  upstreamType: string,
): Record<string, unknown> | null {
  const rows = db
    .select()
    .from(productionOperations)
    .where(eq(productionOperations.runId, parts.runId))
    .all();
  // 只认同一修订号、同一目标的成功行；多条成功时取 attempt 最大的那次。
  const match = rows
    .filter((row) => {
      const upstreamParts = parseOperationKey(row.operationKey);
      return (
        upstreamParts !== null &&
        upstreamParts.planRevision === parts.planRevision &&
        upstreamParts.targetId === parts.targetId &&
        upstreamParts.operationType === upstreamType &&
        row.state === "succeeded"
      );
    })
    .sort((a, b) => b.attempt - a.attempt)[0];
  if (!match) return null;
  return getProductionOperationOutputs(db, parts.runId, match.operationKey);
}

/**
 * 给没有冻结 `snapshotRef` 的操作拼执行快照，数据只来自上游操作已持久化的权威产出，
 * 绝不取任务负载（D-003）。返回 `undefined` 表示某个上游事实缺失，handler 应当报自己的
 * 类型化可恢复错误，而不是猜一个值；`compose_timeline` 属于 planner 冻结的阶段，
 * 仍由 `saveProductionOperationSnapshot` 提供。
 *
 * 各类型要求的上游：`prepare_materials` 只要计划引用与运行级画像；`generate_media` 要成功的
 * `prepare_materials`（gaps 结果没有 manifest，只给计划引用，由 handler 说明缺什么）；
 * `assess_quality` 要成功的 `generate_media`；`repair_media` 要 `generate_media` 与
 * `assess_quality` 两者；`deliver_artifact` 要成功的 `compose_timeline`。
 */
export function composeExecutionSnapshotFromUpstream(
  db: MarkArtLandDb,
  operation: {
    runId: string;
    projectId: string;
    operationKey: string;
    snapshotRef: string | null;
  },
): ProductionExecutionSnapshot | undefined {
  const parts = parseOperationKey(operation.operationKey);
  if (!parts) return undefined;
  const run = db.select().from(productionRuns).where(eq(productionRuns.id, operation.runId)).get();
  // handler 从快照里取冻结的 planRef；没有运行时，兜底会把 run id 当成 plan id，所以这里宁可留空。
  const planRef = run ? { planId: run.planId, revision: run.planRevision } : undefined;
  switch (parts.operationType) {
    case "prepare_materials":
      // profile 是运行级的部署事实：有了它，prepare 服务会校验 manifest，
      // 而不是为部署本来就能合成的素材报 gap。
      return {
        ...(planRef ? { planRef } : {}),
        profile: resolveProductionExecutionProfile(db, operation.projectId),
      };
    case "generate_media": {
      const prepare = succeededUpstreamOutputs(db, parts, "prepare_materials");
      if (!prepare) return undefined;
      // gaps 的 prepare 没有 manifest，缺什么由 handler 说明。
      if (prepare.status !== "ready") return { ...(planRef ? { planRef } : {}) };
      return {
        ...(planRef ? { planRef } : {}),
        manifest: prepare.manifest as MaterialManifest,
        profile: resolveProductionExecutionProfile(db, operation.projectId),
      };
    }
    case "assess_quality": {
      const generate = succeededUpstreamOutputs(db, parts, "generate_media");
      if (!generate) return undefined;
      return {
        ...(planRef ? { planRef } : {}),
        generationSnapshot: generate.snapshot as GenerationSnapshot,
        media: generate.media as GeneratedMedia,
        outcome: generate.outcome as { state?: string; media?: GeneratedMedia },
      };
    }
    case "repair_media": {
      const generate = succeededUpstreamOutputs(db, parts, "generate_media");
      const assess = succeededUpstreamOutputs(db, parts, "assess_quality");
      if (!generate || !assess) return undefined;
      return {
        ...(planRef ? { planRef } : {}),
        generationSnapshot: generate.snapshot as GenerationSnapshot,
        media: generate.media as GeneratedMedia,
        evidences: assess.evidences as QualityEvidence[],
        // budgetView 留空：等预算 owner 冻结后再填，handler 会报类型化的可恢复失败而不是猜。
      };
    }
    case "deliver_artifact": {
      const compose = succeededUpstreamOutputs(db, parts, "compose_timeline");
      if (!compose) return undefined;
      return { artifact: compose.artifact as ArtifactRef };
    }
    default:
      // compose_timeline 由 planner 冻结快照，不在组装范围内。
      return undefined;
  }
}

type ExtendedServices = ProductionServices;

/**
 * 执行旧类型操作（升级前登记的行）：把记录上的快照词翻译成对应端口的入参。
 *
 * 旧行的快照往往不全，所以缺失字段用空占位兜底（空 slice、空 manifest、空能力画像），
 * 让端口自己去判；这条路径只为排空旧任务存在，新操作不再走它。
 * 返回值里 `nextOperations` 只是展示提示，入队仍由 reconcile 负责。
 */
async function handleLegacyService(
  operation: OperationRecord,
  parts: OperationKeyParts,
  services: ProductionServices,
  operationType: LegacyOperationType,
): Promise<ProductionResult<OperationResult>> {
  const snapshot = snapshotOf(operation);
  const planRef = planRefFromParts(parts, snapshot);
  if (operationType === "planSkillRunner") {
    const result = await services.planSkillRunner({
      kind: "plan",
      planRef,
      slice: snapshot.slice ?? {
        goal: "",
        shotIds: [],
        groupIds: [],
        anchorIds: [],
        factIds: [],
        contextNotes: "",
      },
      allowedTools: [],
    });
    if (!result.ok) return result;
    return productionOk({ outputs: { patch: result.value.patch, repair: result.value.repair } });
  }
  if (operationType === "commitPlan") {
    const result = await services.commitPlan({
      patch: (snapshot as { patch?: unknown }).patch as Parameters<
        ProductionServices["commitPlan"]
      >[0]["patch"],
      actor: "worker",
    });
    if (!result.ok) return result;
    return productionOk({ outputs: result.value as unknown as Record<string, unknown> });
  }
  if (operationType === "prepareMaterials") {
    const result = await services.prepareMaterials({
      planRef,
      groupId: parts.targetId,
      profile: snapshot.profile ?? null,
    });
    if (!result.ok) return result;
    return productionOk({ outputs: result.value as unknown as Record<string, unknown> });
  }
  if (operationType === "compileRequest") {
    const result = await services.compileRequest({
      planRef,
      groupId: parts.targetId,
      manifest: snapshot.manifest ?? ({ manifestId: "", materials: [] } as MaterialManifest),
      profile: snapshot.profile ?? ({} as CapabilityProfile),
      ...(snapshot.slice ? { slice: snapshot.slice } : {}),
    } as Parameters<ProductionServices["compileRequest"]>[0]);
    if (!result.ok) return result;
    return productionOk({
      outputs: { snapshot: result.value.snapshot },
      nextOperations: ["generate_media"],
    });
  }
  if (operationType === "submitGeneration") {
    const generationSnapshot = snapshot.generationSnapshot ?? snapshot;
    const result = await services.submitGeneration({
      snapshot: generationSnapshot as Parameters<
        ProductionServices["submitGeneration"]
      >[0]["snapshot"],
      profile: snapshot.profile,
    } as Parameters<ProductionServices["submitGeneration"]>[0]);
    if (!result.ok) return result;
    return productionOk({
      outputs: { outcome: result.value.outcome },
      nextOperations: ["assess_quality"],
    });
  }
  if (operationType === "assessQuality") {
    const generationSnapshot = snapshot.generationSnapshot ?? snapshot;
    const media = snapshot.media ?? snapshot.outcome?.media ?? ({} as GeneratedMedia);
    const result = await services.assessQuality({
      snapshot: generationSnapshot as Parameters<
        ProductionServices["assessQuality"]
      >[0]["snapshot"],
      media,
      ...(snapshot.plan ? { plan: snapshot.plan } : {}),
    } as Parameters<ProductionServices["assessQuality"]>[0]);
    if (!result.ok) return result;
    return productionOk({ outputs: { evidences: result.value.evidences } });
  }
  if (operationType === "planRepair") {
    const generationSnapshot = snapshot.generationSnapshot ?? snapshot;
    const result = await services.planRepair({
      snapshot: generationSnapshot as Parameters<ProductionServices["planRepair"]>[0]["snapshot"],
      evidences: snapshot.evidences ?? ([] as QualityEvidence[]),
      attempt: operation.attempt,
      budgetView: snapshot.budgetView ?? ({} as BudgetView),
    });
    if (!result.ok) return result;
    return productionOk({
      outputs: { proposal: result.value.proposal },
      nextOperations: ["repair_media"],
    });
  }
  // 剩下的就是 renderTimeline；旧行的冻结时间线缺失时给一条空时间线占位。
  const timeline =
    snapshot.plannedTimeline ??
    ({
      deliverableId: parts.targetId,
      fps: { num: 30, den: 1 },
      totalDurationMs: 1,
      items: [],
      missingSelections: [],
      spec: { widthPx: 0, heightPx: 0, container: "mp4" },
    } as PlannedTimeline);
  const result = await services.renderTimeline({
    planRef,
    timeline: {
      timelineId: timeline.deliverableId,
      revision: parts.planRevision,
      fps: timeline.fps,
      durationMs: timeline.totalDurationMs,
    },
    plannedTimeline: timeline,
    mediaSelections: snapshot.mediaSelections,
    plan: snapshot.plan,
  } as Parameters<ProductionServices["renderTimeline"]>[0]);
  if (!result.ok) return result;
  return productionOk({ outputs: { artifact: result.value.artifact } });
}

/**
 * 准备素材：调用 `prepareMaterials` 端口，并把结果收敛成两种输出形状——
 * `ready` 带 manifest，否则带 gaps。下游 `generate_media` 依赖这个 `status` 字段判断能否继续。
 */
async function handlePrepareMaterials(
  operation: OperationRecord,
  parts: OperationKeyParts,
  services: ProductionServices,
): Promise<ProductionResult<OperationResult>> {
  const snapshot = snapshotOf(operation);
  const result = await services.prepareMaterials({
    planRef: planRefFromParts(parts, snapshot),
    groupId: parts.targetId,
    profile: snapshot.profile ?? null,
  });
  if (!result.ok) return result;
  return productionOk({
    outputs:
      result.value.status === "ready"
        ? { status: "ready", manifest: result.value.manifest }
        : { status: "gaps", gaps: result.value.gaps },
  });
}

/**
 * 生成媒体：先用冻结的 manifest 与能力画像编译请求，再提交生成。
 *
 * 前置条件：快照必须带冻结的 manifest 与 profile，否则返回 `reference_unavailable`（可重试）——
 * 没有它们就没法固定这次生成的输入。只有 `succeeded`/`generated_with_audio` 两个终态才带
 * `media`；`generated_with_audio` 额外标 `nativeAudio: true`，供质量评估走原生音频检查。
 */
async function handleGenerateMedia(
  operation: OperationRecord,
  parts: OperationKeyParts,
  services: ExtendedServices,
): Promise<ProductionResult<OperationResult>> {
  const snapshot = snapshotOf(operation);
  const manifest = snapshot.manifest;
  const profile = snapshot.profile;
  if (!manifest || !profile) {
    return productionError(
      "reference_unavailable",
      "generate_media requires the frozen material manifest and capability profile",
      {
        recoverable: true,
        details: { operationKey: operation.operationKey },
      },
    );
  }
  const planRef = planRefFromParts(parts, snapshot);
  const compiled = await services.compileRequest({
    planRef,
    groupId: parts.targetId,
    manifest,
    profile,
    ...(snapshot.slice ? { slice: snapshot.slice } : {}),
  } as Parameters<ProductionServices["compileRequest"]>[0]);
  if (!compiled.ok) return compiled;
  const generated = await services.submitGeneration({
    snapshot: compiled.value.snapshot,
    profile,
  } as Parameters<ProductionServices["submitGeneration"]>[0]);
  if (!generated.ok) return generated;

  // 两个终态都算生成结束，区别只在有没有原生音轨。
  const outcome = generated.value.outcome;
  const terminalStates = ["succeeded", "generated_with_audio"] as const;
  return productionOk({
    outputs: {
      snapshot: compiled.value.snapshot,
      outcome,
      ...((terminalStates as readonly string[]).includes(outcome.state)
        ? {
            media: (outcome as { media: unknown }).media,
            nativeAudio: outcome.state === "generated_with_audio",
          }
        : {}),
    },
  });
}

/**
 * 质量评估：用冻结的生成快照加已持久化的媒体做评估。
 *
 * 快照过不了 `GenerationSnapshotSchema` 属于输入坏了，返回 `invalid_input`（不可重试）；
 * 媒体缺失是可恢复的 `reference_unavailable`，等 `generate_media` 的产出落库后重试。
 * 原生音频的产物会在交给质量服务前打上 `nativeAudio: true`，触发针对性的音频检查。
 */
async function handleAssessQuality(
  operation: OperationRecord,
  _parts: OperationKeyParts,
  services: ExtendedServices,
): Promise<ProductionResult<OperationResult>> {
  const snapshot = snapshotOf(operation);
  const generationSnapshot = snapshot.generationSnapshot ?? snapshot;
  const parsedSnapshot = GenerationSnapshotSchema.safeParse(generationSnapshot);
  if (!parsedSnapshot.success) {
    return productionError(
      "invalid_input",
      "assess_quality requires a valid frozen generation snapshot",
      {
        recoverable: false,
        details: { issues: parsedSnapshot.error.issues.map((issue) => issue.message) },
      },
    );
  }
  // 兼容三种携带媒体的写法：顶层 media、candidate、或 outcome.media。
  const media = snapshot.media ?? snapshot.candidate ?? snapshot.outcome?.media;
  if (!media) {
    return productionError(
      "reference_unavailable",
      "assess_quality requires the persisted generated media from generate_media",
      {
        recoverable: true,
        details: { operationKey: operation.operationKey },
      },
    );
  }

  // outcome 是 generated_with_audio 时给媒体打标，质量服务据此做原生音频检查。
  const isNativeAudio = snapshot.outcome?.state === "generated_with_audio";

  const result = await services.assessQuality({
    snapshot: parsedSnapshot.data,
    media: {
      ...(media as unknown as Record<string, unknown>),
      ...(isNativeAudio ? { nativeAudio: true } : {}),
    },
    ...(snapshot.plan ? { plan: snapshot.plan } : {}),
  } as Parameters<ProductionServices["assessQuality"]>[0]);
  if (!result.ok) return result;
  return productionOk({ outputs: { evidences: result.value.evidences } });
}

/**
 * 修复计划：需要冻结的生成快照（过 schema）、质量证据与预算视图三样齐全，缺一样返回
 * `reference_unavailable`（可重试）。`attempt` 取操作记录上的尝试号，供修复策略判断还能改几轮。
 * 这里只产出修复提案，不落库也不入队。
 */
async function handleRepairMedia(
  operation: OperationRecord,
  _parts: OperationKeyParts,
  services: ProductionServices,
): Promise<ProductionResult<OperationResult>> {
  const snapshot = snapshotOf(operation);
  const generationSnapshot = snapshot.generationSnapshot ?? snapshot;
  const parsedSnapshot = GenerationSnapshotSchema.safeParse(generationSnapshot);
  if (!parsedSnapshot.success || !snapshot.evidences || !snapshot.budgetView) {
    return productionError(
      "reference_unavailable",
      "repair_media requires frozen snapshot, quality evidence and budget view",
      {
        recoverable: true,
        details: { operationKey: operation.operationKey },
      },
    );
  }
  const result = await services.planRepair({
    snapshot: parsedSnapshot.data,
    evidences: snapshot.evidences,
    attempt: operation.attempt,
    budgetView: snapshot.budgetView,
  });
  if (!result.ok) return result;
  return productionOk({ outputs: { proposal: result.value.proposal } });
}

/**
 * 合成时间线：需要冻结的时间线、媒体选择与计划三者齐全，缺一样返回 `reference_unavailable`
 * （可重试）。时间线标识沿用 `plannedTimeline.deliverableId`，修订号取操作键里的
 * `planRevision`，保证同一次计划修订只产出同一份时间线。
 */
async function handleComposeTimeline(
  operation: OperationRecord,
  parts: OperationKeyParts,
  services: ExtendedServices,
): Promise<ProductionResult<OperationResult>> {
  const snapshot = snapshotOf(operation);
  if (!snapshot.plannedTimeline || !snapshot.mediaSelections || !snapshot.plan) {
    return productionError(
      "reference_unavailable",
      "compose_timeline requires frozen timeline, media selections and plan",
      {
        recoverable: true,
        details: { operationKey: operation.operationKey },
      },
    );
  }
  const result = await services.renderTimeline({
    planRef: planRefFromParts(parts, snapshot),
    timeline: {
      timelineId: snapshot.plannedTimeline.deliverableId,
      revision: parts.planRevision,
      fps: snapshot.plannedTimeline.fps,
      durationMs: snapshot.plannedTimeline.totalDurationMs,
    },
    plannedTimeline: snapshot.plannedTimeline,
    mediaSelections: snapshot.mediaSelections,
    plan: snapshot.plan,
  } as Parameters<ProductionServices["renderTimeline"]>[0]);
  if (!result.ok) return result;
  return productionOk({ outputs: { artifact: result.value.artifact } });
}

/**
 * 交付：校验合成产物的引用形状与磁盘上的实体。
 *
 * 只在本地（`location.kind === "local_path"`）且文件非空时算交付完成；引用非法、只有远端地址、
 * 或文件不在磁盘上都返回 `reference_unavailable`（可重试），避免产出一个打不开的交付物。
 * 本函数不复制、不搬运文件，只做可用性判定。
 */
async function handleDeliverArtifact(
  operation: OperationRecord,
): Promise<ProductionResult<OperationResult>> {
  const artifact = snapshotOf(operation).artifact;
  const parsed = ArtifactRefSchema.safeParse(artifact);
  if (!parsed.success) {
    return productionError(
      "reference_unavailable",
      "deliver_artifact requires the composed artifact from compose_timeline",
      {
        recoverable: true,
        details: { operationKey: operation.operationKey },
      },
    );
  }
  if (parsed.data.location.kind !== "local_path") {
    return productionError(
      "reference_unavailable",
      "deliver_artifact cannot complete from a remote-only artifact",
      { recoverable: true, details: {} },
    );
  }
  try {
    const file = await stat(parsed.data.location.value);
    if (!file.isFile() || file.size <= 0) throw new Error("artifact file is empty");
  } catch (error) {
    return productionError("reference_unavailable", "composed artifact is not available on disk", {
      recoverable: true,
      details: {
        location: parsed.data.location.value,
        error: error instanceof Error ? error.message : String(error),
      },
    });
  }
  return productionOk({ outputs: { artifact: parsed.data } });
}

type Handler = (
  operation: OperationRecord,
  parts: OperationKeyParts,
  services: ProductionServices,
) => Promise<ProductionResult<OperationResult>>;

/** 规范化操作类型到处理函数的映射；`as Handler` 是把窄化的端口参数类型放宽到统一签名。 */
const HANDLER_MAP: Record<OperationType, Handler> = {
  prepare_materials: handlePrepareMaterials,
  generate_media: handleGenerateMedia as Handler,
  assess_quality: handleAssessQuality as Handler,
  repair_media: handleRepairMedia,
  compose_timeline: handleComposeTimeline as Handler,
  deliver_artifact: (operation) => handleDeliverArtifact(operation),
};

/**
 * 执行一条生产操作：解析操作键，按类型路由到对应的处理函数。
 *
 * 操作键解析失败或类型未注册都返回 `invalid_input`（不可重试）。规范化类型走
 * `HANDLER_MAP`，旧类型（升级前登记的行）走服务端口那条路径。
 * 副作用由各处理函数决定；本函数自己不写库。
 */
export async function executeProductionOperation(
  operation: OperationRecord,
  services: ProductionServices,
): Promise<ProductionResult<OperationResult>> {
  const parts = parseOperationKey(operation.operationKey);
  if (!parts) {
    return productionError("invalid_input", "Cannot parse operation key", {
      recoverable: false,
      details: { operationKey: operation.operationKey },
    });
  }
  if (!isProductionOperation(parts.operationType)) {
    return productionError(
      "invalid_input",
      `Unknown production operation type: ${parts.operationType}`,
      {
        recoverable: false,
        details: { operationKey: operation.operationKey, operationType: parts.operationType },
      },
    );
  }
  if ((CANONICAL_OPERATION_TYPES as readonly string[]).includes(parts.operationType)) {
    return HANDLER_MAP[parts.operationType as OperationType](operation, parts, services);
  }
  return handleLegacyService(
    operation,
    parts,
    services,
    parts.operationType as LegacyOperationType,
  );
}
