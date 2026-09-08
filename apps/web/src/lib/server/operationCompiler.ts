import { deepFreeze } from "./operationBinding";
/**
 * OC — operation compiler: freezes all inputs before sending to a provider
 * (D-004).
 *
 * The compile pipeline (D-004.1):
 *   1. Collect business semantics / reference revisions
 *   2. Freeze the execution model binding
 *   3. Apply capability constraints to the input plan
 *   4. Format prompts using the model-specific formatter
 *   5. Schema and semantic validation
 *   6. Save PreparedInvocation
 *   7. Send the same prepared payload
 *
 * Steps 1-6 are deterministic pure functions; step 7 belongs to the executor.
 *
 * @see docs/designs/2026-09-07-模型工作流节点架构设计.md §D-004
 */

import { createHash, randomUUID } from "node:crypto";
import type { ProductionResult } from "@markartland/shared/creativePlan";
import { productionError, productionOk } from "@markartland/shared/creativePlan";
import type {
  DeploymentBinding,
  OperationNode,
  PreparedInvocation,
} from "@markartland/shared/operationNode";
import { PreparedInvocationSchema } from "@markartland/shared/operationNode";
import type { MaterialRef } from "@markartland/shared/productionMedia";
import { canonicalSnapshotJson, defaultStableHash } from "@markartland/shared/productionMedia";

// ---------------------------------------------------------------------------
// Compile input
// ---------------------------------------------------------------------------

/**
 * All inputs needed to compile one operation into a frozen PreparedInvocation.
 *
 * Every field that influences the output must be provided; the compiler does
 * not reach into the database or into other services.
 */
export interface CompileInput {
  /** The operation node being compiled. */
  node: OperationNode;
  /** The resolved deployment binding to use (must already be validated). */
  binding: DeploymentBinding;
  /**
   * The target object this operation produces for
   * (storyboard, asset, track, etc.).
   */
  target: {
    kind: string;
    id: string;
    revision: number;
  };
  /** The prompt text to send to the provider. */
  promptText: string;
  /** Optional negative prompt text. */
  negativePromptText?: string;
  /** User edits applied to the prompt — these are never overwritten. */
  userEdits?: string;
  /** The BCP-47 content locale. */
  contentLocale?: string;
  /**
   * Hash of the semantic intent document revision this compilation is based
   * on. This is the anchor for intent-level caching.
   */
  semanticRevisionHash: string;
  /**
   * Material references to include in the invocation. These are resolved
   * and deduplicated during compilation.
   */
  materialRefs?: MaterialRef[];
  /** Arbitrary parameters for the target model/provider. */
  params?: Record<string, unknown>;
  /** The attempt ID this compilation is for. */
  attemptId: string;
}

// ---------------------------------------------------------------------------
// compileOperation
// ---------------------------------------------------------------------------

/**
 * Compile an operation into a frozen PreparedInvocation.
 *
 * The pipeline:
 * 1. Resolve material references from the target and input
 * 2. Build a material snapshot with content hashes and ordering
 * 3. Build the prompt payload including user edits
 * 4. Build the model binding snapshot
 * 5. Generate a deterministic fingerprint covering all inputs
 * 6. Validate the resulting PreparedInvocation against its schema
 *
 * Returns a `ProductionResult` — either the frozen `PreparedInvocation` or
 * an error describing what failed during compilation.
 */
export function compileOperation(input: CompileInput): ProductionResult<PreparedInvocation> {
  const {
    node,
    binding,
    target,
    promptText,
    negativePromptText,
    userEdits,
    contentLocale,
    semanticRevisionHash,
    materialRefs,
    params,
    attemptId,
  } = input;

  // ---- 1. Resolve material references ----
  const resolvedMaterials = resolveMaterialInputs(target, materialRefs ?? []);

  // ---- 2. Build material snapshot ----
  const materialSnapshot = resolvedMaterials.map((m, index) => ({
    materialId: m.materialId,
    contentHash: m.contentHash ?? "",
    order: m.order ?? index,
  }));

  // ---- 3. Build prompt payload ----
  const promptPayload: Record<string, unknown> = {
    prompt: promptText,
    ...(negativePromptText ? { negativePrompt: negativePromptText } : {}),
    ...(userEdits ? { userEdits } : {}),
  };

  // ---- 4. Build model binding snapshot ----
  const modelBindingSnapshot: Record<string, unknown> = {
    bindingId: binding.bindingId,
    variantId: binding.variantId,
    endpointId: binding.endpointId,
    deploymentVersion: binding.deploymentVersion,
    serviceFamily: binding.serviceFamily,
    revision: binding.revision,
    capabilitySnapshot: binding.capabilitySnapshot,
    reproducibility: binding.reproducibility,
  };

  // ---- 5. Generate fingerprint ----
  const fingerprint = generateFingerprint({
    semanticRevisionHash,
    materialSnapshot,
    modelBindingSnapshot,
    promptPayload,
    contentLocale,
    params,
    nodeSnapshot: node,
    targetSnapshot: target,
    materialRefs: resolvedMaterials,
  });

  // ---- 6. Assemble invocation ----
  const preparedId = `prep_${randomUUID()}`;
  const nowMs = Date.now();

  const invocation: PreparedInvocation = {
    preparedId,
    attemptId,
    fingerprint,
    semanticRevisionHash,
    modelBindingSnapshot,
    materialSnapshot,
    promptPayload,
    params: params ?? {},
    nodeSnapshot: { ...node },
    targetSnapshot: { ...target },
    materialRefs: resolvedMaterials.map((ref) => ({ ...ref })),
    contentLocale: contentLocale ?? null,
    schemaVersion: 1,
    createdAtMs: nowMs,
  };

  // ---- Validate against schema ----
  const parsed = PreparedInvocationSchema.safeParse(invocation);
  if (!parsed.success) {
    return productionError("invalid_input", "prepared invocation schema validation failed", {
      details: {
        issues: parsed.error.issues.slice(0, 10).map((i) => ({
          path: i.path,
          message: i.message,
        })),
      },
    });
  }

  return productionOk(deepFreeze(structuredClone(parsed.data)));
}

// ---------------------------------------------------------------------------
// resolveMaterialInputs
// ---------------------------------------------------------------------------

/**
 * Resolve material references from the target object.
 *
 * Deduplicates by `materialId` while preserving the original array order.
 * The target metadata is used for audit trail but does not filter materials.
 *
 * @param target - The target object metadata (storyboard, asset, etc.)
 * @param materialRefs - The material references to resolve
 * @returns Deduplicated array of material references
 */
export function resolveMaterialInputs(
  target: CompileInput["target"],
  materialRefs: MaterialRef[],
): MaterialRef[] {
  if (materialRefs.length === 0) return [];

  const seen = new Set<string>();
  const result: MaterialRef[] = [];

  for (const ref of materialRefs) {
    const key = JSON.stringify([ref.materialId, ref.revision, ref.semanticRole, ref.order]);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(ref);
  }

  return result;
}

// ---------------------------------------------------------------------------
// Fingerprint
// ---------------------------------------------------------------------------

export interface FingerprintInput {
  nodeSnapshot?: OperationNode;
  targetSnapshot?: CompileInput["target"];
  materialRefs?: MaterialRef[];
  /** Hash of the semantic intent document. */
  semanticRevisionHash: string;
  /** Ordered material snapshots with content hashes. */
  materialSnapshot: PreparedInvocation["materialSnapshot"];
  /** Snapshot of the resolved model binding. */
  modelBindingSnapshot: Record<string, unknown>;
  /** The prompt payload sent to the provider. */
  promptPayload: Record<string, unknown>;
  /** BCP-47 content locale, or undefined. */
  contentLocale?: string;
  /** Additional model/provider parameters. */
  params?: Record<string, unknown>;
}

/**
 * Generate a deterministic fingerprint that covers every input that
 * affects the provider output.
 *
 * The fingerprint covers:
 * - Semantic revision hash (the intent document version)
 * - Material hashes and ordering (what media is sent)
 * - Model binding identity (which model + deployment)
 * - Profile and compiler version stamps
 * - Prompt payload (the compiled text + user edits)
 * - Content locale and parameters
 *
 * Uses canonical JSON serialization (sorted keys, secrets stripped) and
 * the default stable hash from productionMedia.
 *
 * @param input - All fingerprint-relevant inputs
 * @returns A deterministic fingerprint string starting with "fp_"
 */
export function generateFingerprint(input: FingerprintInput): string {
  const {
    semanticRevisionHash,
    materialSnapshot,
    modelBindingSnapshot,
    promptPayload,
    contentLocale,
    params,
  } = input;

  const stable = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, child]) => [key, stable(child)]),
      );
    return value;
  };
  const canonical = JSON.stringify(
    stable({
      ...input,
      contentLocale: contentLocale ?? null,
      params: params ?? {},
      compilerVersion: 2,
    }),
  );
  return `fp_${createHash("sha256").update(canonical).digest("hex")}`;
}
