import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import {
  type MarkArtLandDb,
  assets,
  comfyApiFiles,
  derivedAssets,
  materializeForProvider,
  modelBindings,
} from "@markartland/db";
import {
  type VendorVideoTransport,
  type VideoJobParams,
  createAsyncJobTransport,
  inputContractFromModel,
  isVendorVideoTransport,
  project,
  providerBaseUrl,
  runAsyncJobTransport,
  runVendorVideoJob,
  specializeDefForModel,
} from "@markartland/providers";
import {
  type ArtifactRef,
  ArtifactRefSchema,
  type CapabilityProfile,
  type CreativePlan,
  type GeneratedMedia,
  GeneratedMediaSchema,
  type GenerationIntent,
  GenerationIntentSchema,
  type GenerationSnapshot,
  GenerationSnapshotSchema,
  type MaterialManifest,
  type MaterialRef,
  type PlanSlice,
  type ProductionResult,
  type ProductionServices,
  type ProviderDef,
  type QualityEvidence,
  productionError,
  productionOk,
  validateCreativePlan,
  validateMaterialManifest,
} from "@markartland/shared";
import { and, eq, isNull } from "drizzle-orm";
import { runComfyJob } from "./comfyClient";
import type { OperationActor, OperationSource } from "./dataObjects/contracts";
import { commitPlanPatch, readCreativePlanRevision } from "./dataObjects/creativePlanCommands";
import { providerPolicyFetch } from "./outboundPolicy";
import { planMaterials } from "./productionMaterialPlanner";
import { prepareMaterial } from "./productionMaterialService";
import { computeInvalidation } from "./productionPlanProjector";
import { type GenerationCandidate, assessMediaQuality } from "./productionQualityService";
import { renderDelivery } from "./productionRender";
import { proposeRepair } from "./productionRepairPlanner";
import { type PlannedTimeline, buildDeliveryTimeline } from "./productionTimeline";
import {
  enabledProviderConfigsForOwner,
  resolveOwnerIdForProject,
} from "./providerConfigResolution";
import { visibleProviderDefinitions } from "./providerDefinitions";
import { hydrateProviderConfig } from "./secrets";
import { storeRemoteAsset } from "./storage";

/** Runtime-only data carried beside a frozen production snapshot. */
export interface ProductionExecutionSnapshot {
  planRef?: { planId: string; revision: number };
  plan?: CreativePlan;
  slice?: PlanSlice;
  profile?: CapabilityProfile | null;
  manifest?: MaterialManifest;
  generationSnapshot?: GenerationSnapshot;
  /** Provider-facing body is intentionally optional; B's snapshot remains authoritative. */
  media?: GeneratedMedia;
  outcome?: { state?: string; media?: GeneratedMedia };
  candidate?: GenerationCandidate;
  evidences?: QualityEvidence[];
  budgetView?: Parameters<typeof proposeRepair>[2];
  plannedTimeline?: PlannedTimeline;
  mediaSelections?: Record<string, string>;
  artifact?: ArtifactRef;
  deliverable?: unknown;
  selections?: Record<string, unknown>;
}

type CompileInput = Parameters<ProductionServices["compileRequest"]>[0] & {
  slice?: PlanSlice;
};
type SubmitInput = Parameters<ProductionServices["submitGeneration"]>[0] & {
  profile?: CapabilityProfile | null;
  materialLocations?: Record<string, string>;
};
type AssessInput = Parameters<ProductionServices["assessQuality"]>[0] & {
  plan?: CreativePlan;
};
type RenderInput = Parameters<ProductionServices["renderTimeline"]>[0] & {
  plannedTimeline?: PlannedTimeline;
  mediaSelections?: Record<string, string>;
  plan?: CreativePlan;
};

function fail<T>(message: string, details: Record<string, unknown> = {}): ProductionResult<T> {
  return productionError("reference_unavailable", message, { recoverable: true, details });
}

function planFor(
  db: MarkArtLandDb,
  projectId: string,
  ref: { planId: string; revision: number },
): ProductionResult<CreativePlan> {
  const result = readCreativePlanRevision(db, projectId, ref);
  if (!result.ok) {
    return productionError(
      "reference_unavailable",
      "frozen creative plan revision is unavailable",
      {
        recoverable: false,
        details: { projectId, planId: ref.planId, revision: ref.revision, reason: result.message },
      },
    );
  }
  return productionOk(result.value.plan);
}

function planRefFromSnapshot(input: { planRef: { planId: string; revision: number } }): {
  planId: string;
  revision: number;
} {
  return input.planRef;
}

function manifestForGroup(plan: CreativePlan, groupId: string): MaterialManifest {
  const group = plan.groups.find((candidate) => candidate.id === groupId);
  const anchorIds = group?.anchorIds ?? [];
  const anchors = anchorIds
    .map((id) => plan.anchors.find((anchor) => anchor.id === id))
    .filter((anchor): anchor is CreativePlan["anchors"][number] => Boolean(anchor));
  const materials: MaterialRef[] = anchors.map((anchor, order) => ({
    materialId: `mat_${groupId}_${anchor.id}`,
    assetId: anchor.assetId,
    candidateId: anchor.candidateId,
    revision: anchor.revision,
    contentHash: anchor.contentHash,
    modality: anchor.kind === "voice" ? "audio" : "image",
    semanticRole: anchor.kind,
    subjectIds: [anchor.id],
    required: true,
    order,
  }));
  // A text-only group is a real production path. The text marker preserves a
  // non-empty F manifest while the B compiler still selects text-to-video.
  if (materials.length === 0) {
    materials.push({
      materialId: `mat_${groupId}_prompt`,
      modality: "text",
      semanticRole: "narration",
      subjectIds: [],
      required: false,
      order: 0,
    });
  }
  return {
    manifestId: `manifest_${plan.planId}_${plan.revision}_${groupId}`,
    planId: plan.planId,
    planRevision: plan.revision,
    materials,
  };
}

function sliceForGroup(plan: CreativePlan, groupId: string): PlanSlice {
  const group = plan.groups.find((candidate) => candidate.id === groupId);
  const shots = plan.shots.filter((shot) => group?.shotIds.includes(shot.id));
  const sceneIds = [...new Set(shots.map((shot) => shot.sceneId))];
  const scenesById = plan.story.scenes.filter((scene) => sceneIds.includes(scene.id));
  const sceneNotes = scenesById
    .map((scene) => {
      if ("summary" in scene) return scene.summary;
      if ("description" in scene) return scene.description;
      return "";
    })
    .filter(Boolean)
    .join("\n");
  const factIds = [
    ...new Set(
      scenesById.flatMap((scene) =>
        "factIds" in scene && Array.isArray((scene as Record<string, unknown>).factIds)
          ? ((scene as Record<string, unknown>).factIds as string[])
          : [],
      ),
    ),
  ];
  return {
    goal: [plan.brief.goal, ...shots.map((shot) => shot.goal)].filter(Boolean).join("\n"),
    shotIds: shots.map((shot) => shot.id),
    groupIds: [groupId],
    anchorIds: group?.anchorIds ?? [],
    factIds,
    contextNotes: sceneNotes,
  };
}

function assetLocation(db: MarkArtLandDb, projectId: string, assetId: string): string | null {
  const asset = db
    .select({
      generatedImagePath: assets.generatedImagePath,
      referenceImagePath: assets.referenceImagePath,
      filePath: assets.filePath,
    })
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.id, assetId)))
    .get();
  if (asset) return asset.generatedImagePath ?? asset.referenceImagePath ?? asset.filePath ?? null;
  const derived = db
    .select({
      generatedImagePath: derivedAssets.generatedImagePath,
      referenceImagePath: derivedAssets.referenceImagePath,
    })
    .from(derivedAssets)
    .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, assetId)))
    .get();
  return derived?.generatedImagePath ?? derived?.referenceImagePath ?? null;
}

function materialLocations(
  db: MarkArtLandDb,
  projectId: string,
  snapshot: GenerationSnapshot,
): ProductionResult<Record<string, string>> {
  const locations: Record<string, string> = {};
  // Snapshot references carry manifest ids (`mat_<group>_<anchor>`), not asset
  // ids — resolve the backing asset through the frozen plan's anchor → asset
  // mapping, falling back to a direct asset-id match.
  const planResult = planFor(db, projectId, snapshot.planRef);
  const anchors = planResult.ok ? planResult.value.anchors : [];
  for (const reference of snapshot.references) {
    const anchor = anchors.find((candidate) => reference.materialId.endsWith(candidate.id));
    const assetId = anchor?.assetId ?? reference.materialId;
    const path = assetLocation(db, projectId, assetId);
    if (!path) {
      return fail("frozen material location is unavailable", { materialId: reference.materialId });
    }
    locations[reference.materialId] = materializeForProvider(path);
  }
  return productionOk(locations);
}

function roleForSnapshot(
  role: string,
): "identity_ref" | "first_frame" | "last_frame" | "reference_video" | "reference_audio" {
  if (role === "first_frame") return "first_frame";
  if (role === "last_frame") return "last_frame";
  if (role === "motion_reference") return "reference_video";
  if (role === "voice" || role === "audio_follow" || role === "narration") return "reference_audio";
  return "identity_ref";
}

function resolveVideoProvider(db: MarkArtLandDb, projectId: string, profile: CapabilityProfile) {
  const ownerId = resolveOwnerIdForProject(db, projectId);
  const configs = enabledProviderConfigsForOwner(db, ownerId);
  // Per-owner definitions (D-005): a personal connection that declares a video
  // model can satisfy the frozen capability profile just like a built-in.
  const definitions = visibleProviderDefinitions(db, ownerId);
  for (const entry of configs) {
    const definition = definitions.find((candidate) => candidate.id === entry.config.providerId);
    if (!definition) continue;
    const model = definition.models.find(
      (candidate) => candidate.kind === "video" && candidate.modelName === profile.modelId,
    );
    if (!model) continue;
    return {
      def: specializeDefForModel(definition, profile.modelId),
      config: hydrateProviderConfig(entry.config),
      model,
    };
  }
  return null;
}

async function submitFrozenGeneration(
  db: MarkArtLandDb,
  projectId: string,
  input: SubmitInput,
  ctx: ProductionExecutionContext = {},
): Promise<ProductionResult<{ outcome: { state: "succeeded"; media: GeneratedMedia } }>> {
  const snapshot = GenerationSnapshotSchema.safeParse(input.snapshot);
  const profile = input.profile;
  if (!snapshot.success || !profile)
    return fail("generation snapshot or capability profile is unavailable");
  const locationResult = input.materialLocations
    ? productionOk(input.materialLocations)
    : materialLocations(db, projectId, snapshot.data);
  if (!locationResult.ok) return locationResult;
  const provider = resolveVideoProvider(db, projectId, profile);
  if (!provider)
    return fail("no enabled provider matches the frozen capability profile", {
      profileId: profile.profileId,
      modelId: profile.modelId,
    });
  const material = snapshot.data.references.map((reference) => ({
    role: roleForSnapshot(reference.semanticRole),
    value: locationResult.value[reference.materialId] ?? "",
  }));
  const intentResult = GenerationIntentSchema.safeParse({
    modality: "video",
    content: { text: snapshot.data.prompt.final, negative: snapshot.data.prompt.negative },
    material,
    request: { maxByRole: {}, wantsVoice: snapshot.data.parameters.generateAudio },
    aspect: snapshot.data.parameters.aspectRatio,
    durationSec:
      snapshot.data.parameters.providerDurationSec &&
      snapshot.data.parameters.providerDurationSec > 0
        ? snapshot.data.parameters.providerDurationSec
        : Math.max(1, Math.round(snapshot.data.parameters.targetDurationMs / 1000)),
    resolution: snapshot.data.parameters.resolution,
    mode: snapshot.data.mode,
    planRef: snapshot.data.planRef,
    groupId: snapshot.data.groupId,
  });
  if (!intentResult.success)
    return productionError(
      "invalid_input",
      "frozen generation snapshot cannot become a provider intent",
      {
        recoverable: false,
        details: { issues: intentResult.error.issues.map((issue) => issue.message) },
      },
    );
  const intent = intentResult.data;
  // D-006: side-effect checkpoints — once cancellation is observed, no further
  // blocking step (submit / download / store) is started.
  const aborted = () => ctx.signal?.aborted ?? false;
  if (aborted()) return fail("cancelled before the provider submit");
  try {
    let storedPath: string;
    if (isVendorVideoTransport(provider.def.transport)) {
      const params: VideoJobParams = {
        modelName: provider.model.modelName,
        prompt: snapshot.data.prompt.final,
        ...(snapshot.data.prompt.negative ? { negativePrompt: snapshot.data.prompt.negative } : {}),
        firstFrame:
          material.find((item) => item.role === "first_frame")?.value ?? material[0]?.value,
        lastFrame: material.find((item) => item.role === "last_frame")?.value,
        durationSec: intent.durationSec ?? 5,
        resolution: intent.resolution ?? "720p",
        aspect: intent.aspect ?? "16:9",
        generateAudio: snapshot.data.parameters.generateAudio,
      };
      const remote = await runVendorVideoJob(
        provider.def.transport as VendorVideoTransport,
        provider.def,
        { ...provider.config, lastTestAt: null, lastTestOk: null },
        params,
        {
          fetchImpl: providerPolicyFetch,
          signal: ctx.signal,
          // The receipt is durable before any poll/download starts, so a retry
          // after a crash can see the accepted submission (D-006).
          onSubmitted: ctx.onSubmitted,
        },
      );
      if (aborted()) return fail("cancelled after the provider submit");
      storedPath = await storeRemoteAsset(db, remote, "videos", ctx.signal, [
        new URL(providerBaseUrl(provider.def, provider.config, provider.model)).origin,
      ]);
    } else if (provider.def.transport === "comfyui") {
      // D-004: the workflow is the one bound in the profile (resolved from the
      // admin's default video model binding) and verified against the hash
      // frozen with the snapshot — never "the latest registered workflow".
      const bound = input.profile?.workflow;
      const workflow = bound
        ? db
            .select({ json: comfyApiFiles.json })
            .from(comfyApiFiles)
            .where(eq(comfyApiFiles.id, bound.workflowId))
            .get()
        : undefined;
      if (!workflow) {
        return fail(
          "no ComfyUI video workflow is bound for production — bind a default video model in Settings",
        );
      }
      if (
        bound?.workflowHash &&
        createHash("sha256").update(workflow.json).digest("hex") !== bound.workflowHash
      ) {
        return fail(
          "the bound ComfyUI video workflow changed after the run froze it — re-bind it in Settings and restart the run",
        );
      }
      const remote = await runComfyJob(
        providerBaseUrl(provider.def, provider.config, provider.model),
        workflow.json,
        intent,
        ctx.signal,
        ctx.onSubmitted,
      );
      if (aborted()) return fail("cancelled after the provider submit");
      storedPath = remote;
    } else if (provider.def.transport === "generic_async_job") {
      const model = provider.def.models.find(
        (candidate) =>
          candidate.kind === "video" && candidate.modelName === provider.model.modelName,
      );
      if (!model) return fail("frozen provider model is not declared");
      const projected = project(intent, inputContractFromModel(model));
      if (!projected.feasible)
        return productionError(
          "reference_unavailable",
          "frozen intent is not supported by the selected provider",
          { recoverable: false, details: { gaps: projected.gaps } },
        );
      const transport = createAsyncJobTransport(
        { ...provider.def, models: [model] },
        { ...provider.config, lastTestAt: null, lastTestOk: null },
        providerPolicyFetch,
      );
      const remote = await runAsyncJobTransport(
        transport,
        {
          model: provider.model.modelName,
          ...projected.payload,
        },
        { signal: ctx.signal },
      );
      if (aborted()) return fail("cancelled after the provider submit");
      storedPath = await storeRemoteAsset(db, remote, "videos", ctx.signal, [
        new URL(providerBaseUrl(provider.def, provider.config, model)).origin,
      ]);
    } else {
      return fail("selected provider transport cannot execute production video generation", {
        transport: provider.def.transport,
      });
    }
    const localPath = materializeForProvider(storedPath);
    let contentHash: string;
    try {
      const bytes = await readFile(localPath);
      contentHash = createHash("sha256").update(bytes).digest("hex");
    } catch {
      return fail("provider result was not persisted as a readable local media file", {
        location: storedPath,
      });
    }
    const media: GeneratedMedia = GeneratedMediaSchema.parse({
      candidateId: `cnd_${snapshot.data.snapshotId}`,
      mediaType: "video",
      contentHash,
      location: { kind: "local_path", value: localPath },
      durationMs: snapshot.data.parameters.targetDurationMs,
      widthPx: null,
      heightPx: null,
      fps: null,
      hasAudio: snapshot.data.parameters.generateAudio,
    });
    return productionOk({ outcome: { state: "succeeded", media } });
  } catch (error) {
    return fail(
      `provider generation failed: ${error instanceof Error ? error.message : String(error)}`,
      {},
    );
  }
}

/** D-006 execution context: the worker's abort signal and the remote-receipt
 * sink ride with the services so every blocking step is cancellable and an
 * accepted remote submission leaves a durable receipt behind. */
export interface ProductionExecutionContext {
  signal?: AbortSignal;
  /** Called with the remote job id as soon as the provider accepts a submit. */
  onSubmitted?: (remoteHandle: string) => void;
}

export function createProductionWorkerServices(
  db: MarkArtLandDb,
  projectId: string,
  execution: ProductionExecutionContext = {},
): ProductionServices {
  const ctx = execution;
  return {
    // Planning is a separate C command/agent entrypoint. Keeping this port
    // explicit prevents E from turning an absent planner into a fake patch.
    planSkillRunner: async () =>
      productionError(
        "reference_unavailable",
        "production planning skill is not available in the worker runtime",
        { recoverable: true },
      ),
    commitPlan: async (input) => {
      const before = readCreativePlanRevision(db, projectId, {
        planId: input.patch.planId,
        revision: input.patch.baseRevision,
      });
      if (!before.ok)
        return productionError("reference_unavailable", "plan revision for commit is unavailable", {
          recoverable: false,
          details: { reason: before.message },
        });
      const committed = commitPlanPatch(
        db,
        {
          projectId,
          actor: input.actor as OperationActor,
          source: "task" as OperationSource,
          operationId: `production:${input.patch.patchId}`,
        },
        { patch: input.patch, requestId: input.patch.patchId },
      );
      if (!committed.ok)
        return productionError(
          committed.code === "version_conflict" ? "stale_revision" : "invalid_input",
          committed.message,
          {
            recoverable: committed.retryable ?? false,
            details: (committed.details ?? {}) as Record<string, unknown>,
          },
        );
      return productionOk({
        planId: committed.value.plan.planId,
        revision: committed.value.revision,
        invalidated: computeInvalidation(before.value.plan, committed.value.plan),
      });
    },
    prepareMaterials: async (input) => {
      const planResult = planFor(db, projectId, input.planRef);
      if (!planResult.ok) return planResult;
      const manifest = manifestForGroup(planResult.value, input.groupId);
      const prepared = prepareMaterial(
        {
          operationKey: `prepare_materials:${input.groupId}`,
          attempt: 1,
          state: "registered",
          inputHash: manifest.manifestId,
          taskId: null,
          remoteHandle: null,
          outputRefs: [],
          updatedAtMs: Date.now(),
        },
        planResult.value,
        manifest,
      );
      if (!prepared.ok) return prepared;
      const gaps = prepared.value.requestedMaterials
        .filter((item) => !item.anchorId)
        .map((item) => ({ semanticRole: item.semanticRole, subjectId: null, reason: item.prompt }));
      if (gaps.length > 0 && input.profile === null) return productionOk({ status: "gaps", gaps });
      const checked = validateMaterialManifest(manifest);
      if (!checked.ok) return checked;
      return productionOk({ status: "ready", manifest: checked.value });
    },
    compileRequest: async (input) => {
      const extended = input as CompileInput;
      const planResult = planFor(db, projectId, input.planRef);
      if (!planResult.ok) return planResult;
      const slice = extended.slice ?? sliceForGroup(planResult.value, input.groupId);
      const { compileGenerationRequest } = await import("@markartland/providers");
      const compiled = compileGenerationRequest({
        planSlice: slice,
        manifest: input.manifest,
        profile: input.profile,
        planRef: input.planRef,
        groupId: input.groupId,
      });
      if (!compiled.ok) return compiled;
      return productionOk({ snapshot: compiled.value.snapshot });
    },
    submitGeneration: async (input) =>
      submitFrozenGeneration(db, projectId, input as SubmitInput, ctx),
    assessQuality: async (input) => {
      const extended = input as AssessInput;
      const snapshot = GenerationSnapshotSchema.safeParse(input.snapshot);
      if (!snapshot.success)
        return productionError(
          "invalid_input",
          "quality assessment requires a valid frozen generation snapshot",
          {
            recoverable: false,
            details: { issues: snapshot.error.issues.map((issue) => issue.message) },
          },
        );
      const media = GeneratedMediaSchema.safeParse(input.media);
      if (!media.success)
        return productionError(
          "reference_unavailable",
          "quality assessment requires persisted generated media",
          {
            recoverable: true,
            details: { issues: media.error.issues.map((issue) => issue.message) },
          },
        );
      const planResult = extended.plan
        ? productionOk(extended.plan)
        : planFor(db, projectId, snapshot.data.planRef);
      if (!planResult.ok) return planResult;
      return assessMediaQuality(
        snapshot.data,
        media.data as GenerationCandidate,
        planResult.value,
      ).then((result) => (result.ok ? productionOk({ evidences: result.value }) : result));
    },
    planRepair: async (input) => {
      const snapshot = GenerationSnapshotSchema.safeParse(input.snapshot);
      if (!snapshot.success)
        return productionError(
          "invalid_input",
          "repair planning requires a valid frozen generation snapshot",
          { recoverable: false, details: {} },
        );
      const planResult = planFor(db, projectId, snapshot.data.planRef);
      if (!planResult.ok) return planResult;
      const proposal = proposeRepair(
        input.evidences,
        planResult.value,
        input.budgetView,
        input.attempt,
      );
      return proposal.ok ? productionOk({ proposal: proposal.value }) : proposal;
    },
    renderTimeline: async (input) => {
      const extended = input as RenderInput;
      let plan: CreativePlan;
      if (extended.plan) {
        plan = extended.plan;
      } else {
        const result = planFor(db, projectId, {
          planId: input.planRef.planId,
          revision: input.planRef.revision,
        });
        if (!result.ok) return result as ProductionResult<{ artifact: ArtifactRef }>;
        plan = result.value;
      }
      if (!extended.plannedTimeline || !extended.mediaSelections)
        return productionError(
          "reference_unavailable",
          "compose_timeline requires a frozen planned timeline and media selections",
          { recoverable: true, details: {} },
        );
      const rendered = await renderDelivery(
        extended.plannedTimeline,
        extended.mediaSelections,
        plan,
      );
      return rendered.ok ? productionOk({ artifact: rendered.value }) : rendered;
    },
  };
}

export function parseProductionSnapshot(
  value: string | null | undefined,
): ProductionExecutionSnapshot | undefined {
  if (!value) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object"
      ? (parsed as ProductionExecutionSnapshot)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Map one enabled video model onto the production CapabilityProfile contract.
 *
 * D-004: the comfy workflow is the one the admin's default video model binding
 * pins (modelBindings kind=video slot=default) — never "the latest registered
 * workflow". Without an explicit binding the profile cannot resolve and
 * production generation fails typed until the model is bound in Settings.
 */
export function resolveProductionExecutionProfile(
  db: MarkArtLandDb,
  projectId: string,
): CapabilityProfile | null {
  const ownerId = resolveOwnerIdForProject(db, projectId);
  const definitions = visibleProviderDefinitions(db, ownerId);
  for (const entry of enabledProviderConfigsForOwner(db, ownerId)) {
    const definition = definitions.find((candidate) => candidate.id === entry.config.providerId);
    if (!definition) continue;
    const model = definition.models.find((candidate) => candidate.kind === "video");
    if (!model) continue;
    const workflow = definition.transport === "comfyui" ? resolveBoundVideoWorkflow(db) : null;
    if (definition.transport === "comfyui" && !workflow) return null;
    return videoModelToCapabilityProfile(definition, model, workflow);
  }
  return null;
}

const COMFY_MODEL_WORKFLOW_RE = /^(comfyui-[a-z0-9-]+):(.+)$/;

/** The workflow row pinned by the admin's global default video model binding. */
function resolveBoundVideoWorkflow(db: MarkArtLandDb): { id: string; hash: string } | null {
  const binding = db
    .select()
    .from(modelBindings)
    .where(
      and(
        isNull(modelBindings.projectId),
        eq(modelBindings.kind, "video"),
        eq(modelBindings.slot, "default"),
      ),
    )
    .get();
  if (!binding || binding.providerId !== "comfyui") return null;
  const parsed = COMFY_MODEL_WORKFLOW_RE.exec(binding.modelName);
  if (!parsed?.[2]) return null;
  const workflowId = parsed[2];
  const row = db
    .select({ json: comfyApiFiles.json })
    .from(comfyApiFiles)
    .where(eq(comfyApiFiles.id, workflowId))
    .get();
  if (!row) return null;
  return { id: workflowId, hash: createHash("sha256").update(row.json).digest("hex") };
}

function videoModelToCapabilityProfile(
  definition: ProviderDef,
  model: Extract<ProviderDef["models"][number], { kind: "video" }>,
  workflow: { id: string; hash: string } | null,
): CapabilityProfile {
  const isComfy = definition.transport === "comfyui";
  // Interim seam envelope (D-004 replaces it with the frozen binding): the
  // builtin model numbers describe the legacy direct-model path, not the
  // adapted production workflow — a falsely tight profile would silently
  // reject valid plans, so the envelope is generous instead.
  const maxReferenceImages = Math.max(model.maxReferenceImages, 9);
  return {
    profileId: `prof_${model.modelName}`,
    profileVersion: 1,
    provider: definition.id,
    service: isComfy
      ? "comfyui_local"
      : definition.transport === "generic_async_job"
        ? definition.id
        : "minimax_h3_v2",
    modelId: model.modelName,
    modes:
      model.promptFormat === "minimax_h3_reference"
        ? ["reference"]
        : model.promptFormat === "ltx_paragraph"
          ? ["text"]
          : ["text", "first", "last", "first_last", "reference"],
    promptStage:
      model.promptFormat === "minimax_h3_reference" ? "h3_rewrite" : "creative_instruction",
    constraints: {
      minDurationMs: 1000,
      maxDurationMs: Math.max(
        model.durations.length > 0 ? Math.max(...model.durations) * 1000 : 5000,
        300_000,
      ),
      maxImages: maxReferenceImages,
      maxVideos: 0,
      maxAudios: 0,
      maxTotalReferences: maxReferenceImages,
      audio: model.supportsAudio ? "optional" : "none",
      resolutions: [...new Set([...model.resolutions, "768P", "2K", "720p", "1080p", "auto"])],
      aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "adaptive"],
    },
    exclusiveModePairs: [],
    // D-004: the workflow binding comes from the admin's default video model
    // binding and its content hash is frozen with every execution snapshot.
    ...(isComfy && workflow
      ? {
          workflow: {
            workflowId: workflow.id,
            workflowHash: workflow.hash,
            nodeMappingVersion: "runtime",
          },
        }
      : {}),
    accountEnabled: true,
    health: { status: "unknown", checkedAtMs: 0 },
  };
}
