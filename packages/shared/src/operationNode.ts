/**
 * ON — operation node protocol: the unified discriminated-union node type
 * system for model workflow definitions (D-001, D-002, D-005, D-015).
 *
 * This is the shared-type layer. It defines:
 * - Node classification (resource / operation / gate / group / workflow / note)
 * - Kind / mode / executor / deployment separation (D-015)
 * - The JSON envelope schema (D-005)
 * - CapabilityVariantRevision (D-015)
 * - OperationInput / OperationOutput ports
 *
 * Pure Zod schemas — no DB, no React, no provider runtime.
 *
 * @see docs/designs/2026-09-07-模型工作流节点架构设计.md
 */

import { z } from "zod";
import { PlanIdSchema } from "./creativePlan.js";
import type { ProductionResult } from "./creativePlan.js";
import { productionError, productionOk } from "./creativePlan.js";

// ---------------------------------------------------------------------------
// Node classification (D-001)
// ---------------------------------------------------------------------------

export const OPERATION_NODE_CATEGORIES = [
  "workflow",
  "operation",
  "resource",
  "gate",
  "group",
  "note",
] as const;
export type OperationNodeCategory = (typeof OPERATION_NODE_CATEGORIES)[number];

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
export type OperationKind = (typeof OPERATION_KINDS)[number];

/**
 * Operation kinds that are restricted to legacy/historical use only.
 * New graphs, default templates, Agent skills and auto-repair MUST NOT
 * create nodes with these kinds. They are retained for API compatibility
 * with existing projects and historical data.
 */
export const LEGACY_ONLY_KINDS: readonly OperationKind[] = ["tts", "lipsync"];

/** Check whether a given operation kind is restricted to legacy use. */
export function isLegacyOnlyKind(kind: OperationKind): boolean {
  return (LEGACY_ONLY_KINDS as readonly OperationKind[]).includes(kind);
}

/** Whether a node category carries an executable adapter. */
export function isOperationCategoryExecutable(category: OperationNodeCategory): boolean {
  return category === "operation" || category === "workflow" || category === "gate";
}

// ---------------------------------------------------------------------------
// Ports — typed input / output declarations (D-002, D-006)
// ---------------------------------------------------------------------------

export const OPERATION_PORT_DIRECTIONS = ["input", "output"] as const;
export type OperationPortDirection = (typeof OPERATION_PORT_DIRECTIONS)[number];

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
export type OperationPortMediaType = (typeof OPERATION_PORT_MEDIA_TYPES)[number];

export const OperationPortSchema = z
  .object({
    portId: PlanIdSchema,
    direction: z.enum(OPERATION_PORT_DIRECTIONS),
    mediaType: z.enum(OPERATION_PORT_MEDIA_TYPES),
    label: z.string().max(120).default(""),
    description: z.string().max(500).default(""),
    /** Cardinality: 1 = single, n = array of that media type. */
    cardinality: z.union([z.literal(1), z.literal("n")]).default(1),
    required: z.boolean().default(false),
    /** Ordinal for deterministic array concatenation (D-006). */
    ordinal: z.number().int().nonnegative().default(0),
  })
  .strict();
export type OperationPort = z.infer<typeof OperationPortSchema>;

export const OperationPortsSchema = z.array(OperationPortSchema).max(50);
export type OperationPorts = z.infer<typeof OperationPortsSchema>;

// ---------------------------------------------------------------------------
// Node identity — the base shape every node carries (D-005 envelope fields)
// ---------------------------------------------------------------------------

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
    /** When true, this node kind is restricted to legacy contexts only. */
    legacyOnly: z.boolean().default(false),
    /** When present, node activation depends on context matching. */
    when: z.record(z.unknown()).nullable().default(null),
    /** maximum attempt count before the node is considered exhausted. */
    maxAttempts: z.number().int().positive().default(3),
  })
  .strict();
export type OperationNode = z.infer<typeof OperationNodeSchema>;

// ---------------------------------------------------------------------------
// Execution binding — kind / mode / executor / deployment (D-015)
// ---------------------------------------------------------------------------

export const ExecutorKindSchema = z.enum([
  "provider_api",
  "comfy_workflow",
  "local_command",
  "human",
  "skill",
]);
export type ExecutorKind = z.infer<typeof ExecutorKindSchema>;

export const CapabilityVariantSchema = z
  .object({
    variantId: PlanIdSchema,
    operationKind: z.enum(OPERATION_KINDS),
    /** The usage mode: "reference", "first_last", "text_to_video", etc. */
    modeId: z.string().min(1).max(80),
    executorRef: z.string().min(1).max(200),
    executorKind: ExecutorKindSchema,
    /** Zod schema for the variant-specific parameters. */
    parameterSchema: z.record(z.unknown()).default({}),
    /** List of required input port ids. */
    requiredInputPorts: z.array(PlanIdSchema).default([]),
    /** List of output port ids this variant produces. */
    outputPortIds: z.array(PlanIdSchema).default([]),
  })
  .strict();
export type CapabilityVariant = z.infer<typeof CapabilityVariantSchema>;

export const CapabilityVariantRevisionSchema = CapabilityVariantSchema.extend({
  revision: z.number().int().nonnegative(),
  /** The exact model/checkpoint/LoRA references this variant was validated against. */
  modelRefs: z.array(PlanIdSchema).default([]),
  /** Evidence/documentation reference for this variant's validity. */
  evidenceRef: z.string().max(500).nullable().default(null),
});
export type CapabilityVariantRevision = z.infer<typeof CapabilityVariantRevisionSchema>;

// ---------------------------------------------------------------------------
// Deployment binding — one variant's endpoint + account + version (D-003, D-016)
// ---------------------------------------------------------------------------

export const DeploymentBindingSchema = z
  .object({
    bindingId: PlanIdSchema,
    variantId: PlanIdSchema,
    endpointId: z.string().min(1).max(200),
    /** Version of the deployment environment (comfy workflow hash, etc.). */
    deploymentVersion: z.string().min(1).max(128),
    serviceFamily: z.string().min(1).max(80),
    /** Snapshot of environment capabilities at deployment time. */
    capabilitySnapshot: z.record(z.unknown()).default({}),
    /** Indicates how reproducible this deployment is. */
    reproducibility: z.enum(["exact", "partial", "unknown"]).default("unknown"),
    revision: z.number().int().nonnegative().default(0),
    active: z.boolean().default(true),
  })
  .strict();
export type DeploymentBinding = z.infer<typeof DeploymentBindingSchema>;

// ---------------------------------------------------------------------------
// OperationRevision — a specific version of an operation node definition
// that includes the full binding/port/prompt context (D-005).
// ---------------------------------------------------------------------------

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
export type OperationRevision = z.infer<typeof OperationRevisionSchema>;

// ---------------------------------------------------------------------------
// WorkflowDefinitionRevision — a container for a set of operation nodes
// and their edges (D-002).
// ---------------------------------------------------------------------------

export const WorkflowDefinitionRevisionSchema = z
  .object({
    id: PlanIdSchema,
    revision: z.number().int().nonnegative(),
    projectId: PlanIdSchema,
    label: z.string().max(120).default(""),
    description: z.string().max(2000).default(""),
    nodes: z.array(PlanIdSchema).default([]),
    state: z.enum(["draft", "valid", "stale", "archived"]).default("draft"),
    /** Default binding fallback for child operations. */
    defaultBinding: DeploymentBindingSchema.nullable().default(null),
    budget: z
      .object({
        hardCapMinor: z.number().int().nonnegative().nullable().default(null),
        currency: z.string().min(3).max(8).default("USD"),
      })
      .default({}),
  })
  .strict();
export type WorkflowDefinitionRevision = z.infer<typeof WorkflowDefinitionRevisionSchema>;

// ---------------------------------------------------------------------------
// Run / Attempt artifacts (D-007)
// ---------------------------------------------------------------------------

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
export type ExecutionAttempt = z.infer<typeof ExecutionAttemptSchema>;

// ---------------------------------------------------------------------------
// PreparedInvocation — the frozen payload sent to a provider (D-004).
// ---------------------------------------------------------------------------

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
export type PreparedInvocation = z.infer<typeof PreparedInvocationSchema>;

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

/** Ensure a node's kind is compatible with its category. */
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

/** Validate that port ids within a node are unique per direction. */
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

/** CapabilityVariant lifecycle states (D-019). */
export const CAPABILITY_LIFECYCLE_STATES = [
  "draft",
  "validated",
  "active",
  "deprecated",
  "revoked",
] as const;
export type CapabilityLifecycleState = (typeof CAPABILITY_LIFECYCLE_STATES)[number];
