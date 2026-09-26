/**
 * ON — 模型工作流定义使用的统一操作节点协议（D-001、D-002、D-005、D-015）。
 *
 * 本文件只定义共享类型与校验规则：节点分类、kind/mode/executor/deployment 边界、JSON 外壳、能力版本和输入输出端口。
 *
 * 这里只包含 Zod schema，不依赖数据库、React 或 provider 运行时。
 *
 * @see docs/designs/2026-09-07-模型工作流节点架构设计.md
 */

import { z } from "zod";
import { PlanIdSchema } from "./creativePlan.js";
import type { ProductionResult } from "./creativePlan.js";
import { productionError, productionOk } from "./creativePlan.js";

// ── 节点分类（D-001） ────────────────────────────────────────────────────────────

export const OPERATION_NODE_CATEGORIES = [
  "workflow",
  "operation",
  "resource",
  "gate",
  "group",
  "note",
] as const;
/** 资源、操作、门禁、分组、工作流或备注节点的分类。 */
export type OperationNodeCategory = (typeof OPERATION_NODE_CATEGORIES)[number];

/** 操作 kind 的全集，包含为读取旧项目而保留的兼容项。 */
export const OPERATION_KINDS = [
  "text.generate",
  "image.generate",
  "video.generate",
  "video.generate.native",
  "audio.generate",
  "audio.reference",
  "tts",
  "lipsync",
  "extract",
  "compose",
  "quality.check",
  "export",
  "prepare.materials",
  "assess.quality",
  "repair.media",
  "compose.timeline",
  "deliver.artifact",
  "plan.proposal",
  "human.handoff",
] as const;
/** 操作节点的稳定 kind 标识。 */
export type OperationKind = (typeof OPERATION_KINDS)[number];

/**
 * 仅供旧流程和历史数据使用的 kind。新图、默认模板、Agent skill 与自动修复不得创建这些节点；保留它们是为了兼容既有项目。
 */
export const LEGACY_ONLY_KINDS: readonly OperationKind[] = ["tts", "lipsync"];

/** 判断 kind 是否仅限旧流程使用。 */
export function isLegacyOnlyKind(kind: OperationKind): boolean {
  return (LEGACY_ONLY_KINDS as readonly OperationKind[]).includes(kind);
}

/** 判断节点类别是否会绑定可执行 adapter。 */
export function isOperationCategoryExecutable(category: OperationNodeCategory): boolean {
  return category === "operation" || category === "workflow" || category === "gate";
}

// ── 输入输出端口声明及媒体类型（D-002、D-006） ─────────────────────────────────────────────

export const OPERATION_PORT_DIRECTIONS = ["input", "output"] as const;
/** 端口的数据流方向。 */
export type OperationPortDirection = (typeof OPERATION_PORT_DIRECTIONS)[number];

/** 端口可传递的媒体类别；`any` 用于不受媒体类型限制的端口。 */
export const OPERATION_PORT_MEDIA_TYPES = [
  "image",
  "video",
  "audio",
  "text",
  "document",
  "mask",
  "depth",
  "pose",
  "timeline",
  "any",
] as const;
/** 端口媒体类别的联合类型。 */
export type OperationPortMediaType = (typeof OPERATION_PORT_MEDIA_TYPES)[number];

export const OperationPortSchema = z
  .object({
    portId: PlanIdSchema,
    direction: z.enum(OPERATION_PORT_DIRECTIONS),
    mediaType: z.enum(OPERATION_PORT_MEDIA_TYPES),
    label: z.string().max(120).default(""),
    description: z.string().max(500).default(""),
    /** `1` 表示单值，`n` 表示该媒体类型的数组。 */
    cardinality: z.union([z.literal(1), z.literal("n")]).default(1),
    required: z.boolean().default(false),
    /** 数组拼接时使用的顺序号，确保输入顺序稳定（D-006）。 */
    ordinal: z.number().int().nonnegative().default(0),
  })
  .strict();
/** 单个带方向、媒体类型和基数约束的端口。 */
export type OperationPort = z.infer<typeof OperationPortSchema>;

/** 单个节点最多声明 50 个端口，限制协议载荷规模。 */
export const OperationPortsSchema = z.array(OperationPortSchema).max(50);
/** 节点的端口列表类型。 */
export type OperationPorts = z.infer<typeof OperationPortsSchema>;

// ── 节点身份与所有节点共用的外壳字段（D-005） ────────────────────────────────────────────────

export const OperationNodeSchema = z
  .object({
    id: PlanIdSchema,
    revision: z.number().int().nonnegative().default(0),
    category: z.enum(OPERATION_NODE_CATEGORIES),
    kind: z.enum(OPERATION_KINDS).nullable().default(null),
    workflowId: PlanIdSchema.nullable().default(null),
    label: z.string().max(120).default(""),
    description: z.string().max(2000).default(""),
    ports: OperationPortsSchema.default([]),
    /** 为 `true` 时，该 kind 只能出现在旧流程上下文。 */
    legacyOnly: z.boolean().default(false),
    /** 存在时，只有运行上下文匹配此条件才激活节点。 */
    when: z.record(z.unknown()).nullable().default(null),
    /** 达到此尝试次数后，运行状态转为耗尽。 */
    maxAttempts: z.number().int().positive().default(3),
  })
  .strict();
/** 图中所有节点共享的基础身份与执行字段。 */
export type OperationNode = z.infer<typeof OperationNodeSchema>;

// ── 执行绑定：kind、mode、executor 与 deployment 分层（D-015） ─────────────────────────

/** 对 `executorKind` 字段执行运行时校验的枚举。 */
export const ExecutorKindSchema = z.enum([
  "provider_api",
  "comfy_workflow",
  "local_command",
  "human",
  "skill",
]);
/** 节点可绑定的 provider API、Comfy 工作流、本地命令、人工或 skill 执行器。 */
export type ExecutorKind = z.infer<typeof ExecutorKindSchema>;

export const CapabilityVariantSchema = z
  .object({
    variantId: PlanIdSchema,
    operationKind: z.enum(OPERATION_KINDS),
    /** 使用模式，例如 `reference`、`first_last`、`text_to_video`。 */
    modeId: z.string().min(1).max(80),
    executorRef: z.string().min(1).max(200),
    executorKind: ExecutorKindSchema,
    /** 此变体参数的 Zod schema 描述。 */
    parameterSchema: z.record(z.unknown()).default({}),
    /** 执行前必须提供的输入端口 ID。 */
    requiredInputPorts: z.array(PlanIdSchema).default([]),
    /** 此变体会产出的输出端口 ID。 */
    outputPortIds: z.array(PlanIdSchema).default([]),
  })
  .strict();
/** 一种操作 kind 在特定 mode 下的执行能力定义。 */
export type CapabilityVariant = z.infer<typeof CapabilityVariantSchema>;

/** 能力变体及验证时模型引用、有效性证据的版本快照。 */
export const CapabilityVariantRevisionSchema = CapabilityVariantSchema.extend({
  revision: z.number().int().nonnegative(),
  /** 验证此变体时使用的精确模型、checkpoint 与 LoRA 引用。 */
  modelRefs: z.array(PlanIdSchema).default([]),
  /** 证明此变体有效的证据或文档引用。 */
  evidenceRef: z.string().max(500).nullable().default(null),
});
/** 带验证修订号及其依据的能力变体快照。 */
export type CapabilityVariantRevision = z.infer<typeof CapabilityVariantRevisionSchema>;

// ── deployment 绑定：变体对应的端点、账户与版本（D-003、D-016） ───────────────────────────────

export const DeploymentBindingSchema = z
  .object({
    bindingId: PlanIdSchema,
    variantId: PlanIdSchema,
    endpointId: z.string().min(1).max(200),
    /** 部署环境版本，例如 Comfy workflow hash。 */
    deploymentVersion: z.string().min(1).max(128),
    serviceFamily: z.string().min(1).max(80),
    /** 部署时环境能力的快照，避免后续环境变化覆盖当时事实。 */
    capabilitySnapshot: z.record(z.unknown()).default({}),
    /** 标明该部署能否按原环境复现。 */
    reproducibility: z.enum(["exact", "partial", "unknown"]).default("unknown"),
    revision: z.number().int().nonnegative().default(0),
    active: z.boolean().default(true),
  })
  .strict();
/** 能力变体与实际部署端点之间的绑定记录。 */
export type DeploymentBinding = z.infer<typeof DeploymentBindingSchema>;

// ── 操作节点定义的具体修订，包含完整绑定、端口与提示词上下文（D-005） ────────────────────────────────────

export const OperationRevisionSchema = z
  .object({
    id: PlanIdSchema,
    operationId: PlanIdSchema,
    revision: z.number().int().nonnegative(),
    kind: z.enum(OPERATION_KINDS),
    workflowId: PlanIdSchema.nullable().default(null),
    scope: z
      .object({
        projectId: PlanIdSchema,
        episodeId: PlanIdSchema.nullable().default(null),
      })
      .strict(),
    target: z
      .object({
        kind: z.string().min(1),
        id: PlanIdSchema,
        revision: z.number().int().nonnegative(),
      })
      .nullable()
      .default(null),
    authoringModelRef: z.string().min(1).nullable().default(null),
    executionBinding: DeploymentBindingSchema.nullable().default(null),
    inputs: z
      .array(
        z.object({
          port: PlanIdSchema,
          source: z.object({
            kind: z.enum(["artifact", "operation_output", "literal"]),
            id: PlanIdSchema,
            revision: z.number().int().nonnegative().optional(),
          }),
        }),
      )
      .max(200)
      .default([]),
    promptRevisionId: PlanIdSchema.nullable().default(null),
    params: z.record(z.unknown()).default({}),
    state: z.enum(["draft", "valid", "stale", "archived"]).default("draft"),
  })
  .strict();
/** 可独立修订和归档的操作定义快照。 */
export type OperationRevision = z.infer<typeof OperationRevisionSchema>;

// ── 工作流修订，容纳一组操作节点及其连线（D-002） ──────────────────────────────────────────────

export const WorkflowDefinitionRevisionSchema = z
  .object({
    id: PlanIdSchema,
    revision: z.number().int().nonnegative(),
    projectId: PlanIdSchema,
    label: z.string().max(120).default(""),
    description: z.string().max(2000).default(""),
    nodes: z.array(PlanIdSchema).default([]),
    state: z.enum(["draft", "valid", "stale", "archived"]).default("draft"),
    /** 子操作未声明绑定时使用的默认 deployment。 */
    defaultBinding: DeploymentBindingSchema.nullable().default(null),
    budget: z
      .object({
        hardCapMinor: z.number().int().nonnegative().nullable().default(null),
        currency: z.string().min(3).max(8).default("USD"),
      })
      .default({}),
  })
  .strict();
/** 一个可版本化的工作流定义及其预算和默认绑定。 */
export type WorkflowDefinitionRevision = z.infer<typeof WorkflowDefinitionRevisionSchema>;

// ── 运行与尝试记录（D-007） ─────────────────────────────────────────────────────────

/** 校验调度器可见的节点运行状态。 */
export const NodeRunStateSchema = z.enum([
  "waiting_dependencies",
  "ready",
  "running",
  "succeeded",
  "failed",
  "exhausted",
  "cancelled",
  "blocked",
]);
/** 含依赖等待、可运行、执行中、完成、失败及阻塞等运行阶段。 */
export type NodeRunState = z.infer<typeof NodeRunStateSchema>;

export const ExecutionAttemptSchema = z
  .object({
    attemptId: PlanIdSchema,
    nodeRunId: PlanIdSchema,
    attempt: z.number().int().positive(),
    taskId: PlanIdSchema.nullable().default(null),
    remoteJobId: z.string().max(200).nullable().default(null),
    state: z.enum([
      "prepared",
      "submitted",
      "running",
      "submission_unknown",
      "succeeded",
      "failed",
      "exhausted",
    ]),
    frozenInput: z.record(z.unknown()).default({}),
    outputRefs: z.array(PlanIdSchema).max(200).default([]),
    errorCode: z.string().max(80).nullable().default(null),
    errorMessage: z.string().max(2000).nullable().default(null),
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();
/** 单次节点执行尝试及其远端任务、冻结输入和输出引用。 */
export type ExecutionAttempt = z.infer<typeof ExecutionAttemptSchema>;

// ── 提交给 provider 前冻结的调用载荷（D-004） ───────────────────────────────────────────

export const PreparedInvocationSchema = z
  .object({
    preparedId: PlanIdSchema,
    attemptId: PlanIdSchema,
    fingerprint: z.string().min(1).max(256),
    semanticRevisionHash: z.string().min(1).max(256),
    modelBindingSnapshot: z.record(z.unknown()).default({}),
    materialSnapshot: z
      .array(
        z.object({
          materialId: PlanIdSchema,
          contentHash: z.string().min(1).max(256),
          order: z.number().int().nonnegative(),
        }),
      )
      .default([]),
    promptPayload: z.record(z.unknown()).default({}),
    params: z.record(z.unknown()).default({}),
    nodeSnapshot: z.record(z.unknown()).default({}),
    targetSnapshot: z.record(z.unknown()).default({}),
    materialRefs: z.array(z.record(z.unknown())).default([]),
    contentLocale: z.string().nullable().default(null),
    schemaVersion: z.number().int().positive().default(1),
    createdAtMs: z.number().int().nonnegative(),
  })
  .strict();
/** 执行尝试实际提交的不可变载荷，供重试与审计复现。 */
export type PreparedInvocation = z.infer<typeof PreparedInvocationSchema>;

// ── 校验辅助函数 ─────────────────────────────────────────────────────────────────

/** 校验节点类别允许该 kind；工作流、资源、分组和备注节点不能绑定 kind。 */
export function validateNodeKindCategory(input: {
  category: OperationNodeCategory;
  kind: OperationKind | null;
}): ProductionResult<true> {
  const { category, kind } = input;
  if (kind === null)
    return category === "operation" || category === "gate"
      ? productionError("invalid_input", "executable node requires a kind")
      : productionOk(true);
  if (category === "operation" && kind !== null) return productionOk(true);
  if (
    category === "gate" &&
    (kind === "quality.check" || kind === "assess.quality" || kind === "human.handoff")
  )
    return productionOk(true);
  if (category === "gate")
    return productionError("invalid_input", "gate kind must be quality or human review");
  if (category === "workflow") {
    if (kind !== null) {
      return productionError("invalid_input", "workflow nodes must not have a kind", {
        details: { kind },
      });
    }
    return productionOk(true);
  }
  if (category === "resource" || category === "group" || category === "note") {
    if (kind !== null) {
      return productionError("invalid_input", "resource/group/note nodes must not have a kind", {
        details: { category, kind },
      });
    }
  }
  return productionOk(true);
}

/** 同一方向内端口 ID 必须唯一；输入和输出端口可以复用相同 ID。 */
export function validatePortUniqueness(ports: OperationPort[]): ProductionResult<true> {
  const inputIds = new Set<string>();
  const outputIds = new Set<string>();
  for (const port of ports) {
    const set = port.direction === "input" ? inputIds : outputIds;
    if (set.has(port.portId)) {
      return productionError("invalid_input", `duplicate port id: ${port.portId}`, {
        details: { portId: port.portId },
      });
    }
    set.add(port.portId);
  }
  return productionOk(true);
}

/** 能力变体的生命周期状态（D-019）。 */
export const CAPABILITY_LIFECYCLE_STATES = [
  "draft",
  "validated",
  "active",
  "deprecated",
  "revoked",
] as const;
/** 能力变体生命周期状态的联合类型。 */
export type CapabilityLifecycleState = (typeof CAPABILITY_LIFECYCLE_STATES)[number];
