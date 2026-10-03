/**
 * 生产 worker 的服务端装配：把 `ProductionServices` 的八个端口接到真实的库、provider 与渲染实现上。
 *
 * 数据通道：生产运行的操作（`prepare_materials`、`generate_media`、`assess_quality`、`repair_media`、
 * `compose_timeline`、`deliver_artifact`）→ 本模块的端口实现 → `creativePlan` 读模型、provider 传输层
 * （vendor 直连 / ComfyUI / generic async）、`productionRender` 与 `storage`。
 * 边界：只做装配与适配，不排任务、不改任务状态；编译、提交、质检、修复这几个端口以冻结快照
 * （`GenerationSnapshot`）为权威输入，本轮执行不得改用「最新方案」或「最新工作流」。
 *
 * 不变量：
 *   1. 冻结优先：方案按 `planRef` 读指定修订，ComfyUI 工作流按 profile 里绑定的 id 读并用快照里的 hash 校验；
 *   2. 取消语义：`ctx.signal` 一旦中止，后续的提交、下载、落盘都不再启动（步骤之间做检查点）；
 *   3. 远端回执先落盘再轮询：`ctx.onSubmitted` 在 provider 接受提交时立刻记录，崩溃后重试能看到已受理的提交。
 *
 * provider 适配（D-020）：能力以冻结的 `CapabilityProfile` 为准，未经契约测试证实的能力不在这里假设；
 * 凭证由 `hydrateProviderConfig` 从个人连接或系统连接解析后传入。
 */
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
  isAsyncJobSubmissionRejected,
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

/**
 * 一次生产执行期间在内存里携带的运行时数据（不落库）。
 *
 * 各字段都按需出现：实现从冻结快照（`GenerationSnapshot`）读权威输入，这里只放已经在内存里算出、
 * 后续步骤要复用的中间值（如已选媒体、已规划的交付时间线），避免重复计算或重复查库。
 */
export interface ProductionExecutionSnapshot {
  /** 冻结的方案引用；读方案时用它定位到指定修订。 */
  planRef?: { planId: string; revision: number };
  /** 已读出的方案对象；带它时端口不再查库。 */
  plan?: CreativePlan;
  slice?: PlanSlice;
  /** 冻结的能力 profile；null 表示这次执行没有可用 profile。 */
  profile?: CapabilityProfile | null;
  manifest?: MaterialManifest;
  /** 冻结的生成快照，是 provider 输入的权威来源。 */
  generationSnapshot?: GenerationSnapshot;
  /** 发给 provider 的媒体；刻意可选——权威输入仍是 B 的快照。 */
  media?: GeneratedMedia;
  outcome?: { state?: string; media?: GeneratedMedia };
  candidate?: GenerationCandidate;
  evidences?: QualityEvidence[];
  budgetView?: Parameters<typeof proposeRepair>[2];
  plannedTimeline?: PlannedTimeline;
  /** 生成组 id → 候选 id 的选择表，供合成时间线时取素材。 */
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
  /** 预解析好的素材本地路径；缺省时端口自己按冻结方案解析。 */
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

/**
 * 造一个 `reference_unavailable` 失败，默认 `recoverable: true`。
 * 本模块的所有失败都走这个形状，让上游按同一个 code 决定是否重试。
 */
function fail<T>(message: string, details: Record<string, unknown> = {}): ProductionResult<T> {
  return productionError("reference_unavailable", message, { recoverable: true, details });
}

/**
 * 读指定修订的方案；读不到返回 `reference_unavailable`（不可恢复）。
 *
 * 一定按 `ref` 指定的修订读，不退回最新版：执行期间方案可能已被改，退回最新版会让这一次
 * 生成与冻结快照不一致。
 */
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

/** 取输入里的方案引用（`planId` 加修订号）；本模块读方案一律以它为准，不另找来源。 */
function planRefFromSnapshot(input: { planRef: { planId: string; revision: number } }): {
  planId: string;
  revision: number;
} {
  return input.planRef;
}

/**
 * 为一个生成组建素材清单（F manifest）：组里每个 anchor 出一条素材，顺序按 anchor 声明序。
 *
 * 纯文本组（没有任何 anchor）也要给出非空清单：补一条 `modality: "text"` 的占位素材，
 * 这样 F 的清单校验能过，而 B 的编译器仍会按文本走 text-to-video。
 */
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
  // 纯文本组是真实存在的生产路径：占位素材让 F 的清单非空，同时不改变 B 走 text-to-video 的选择。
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

/**
 * 把生成组压成一份有界的规划切片（`PlanSlice`）：目标文本取方案目标加各镜头目标的拼接，
 * 带上镜头 id、组 id、anchor id、场景事实 id 与场景摘要笔记。
 *
 * 给规划技能的是上下文而不是全量方案，所以这里只挑与这个组相关的场景与事实。
 */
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

/**
 * 找一个素材对象的可读本地路径：先查 `assets`，再查 `derivedAssets`。
 *
 * 返回 null 表示各路径字段都为空（生成图、参考图、原文件依次取第一个非空）。所有查询都带 `projectId`，
 * 别的项目的资产查不到。
 */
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

/**
 * 把冻结快照里的素材引用解析成 provider 可用的本地路径，键是 `materialId`。
 *
 * 快照里的引用存的是清单 id（`mat_<组>_<anchor>`）而不是资产 id，所以先按冻结方案的
 * anchor → asset 映射反查资产，再退回直接把 `materialId` 当资产 id 试。任一条解析不到就整体失败，
 * 不跳过——少一个素材的生成结果不可用。
 */
function materialLocations(
  db: MarkArtLandDb,
  projectId: string,
  snapshot: GenerationSnapshot,
): ProductionResult<Record<string, string>> {
  const locations: Record<string, string> = {};
  // 引用里是清单 id，不是资产 id：用冻结方案的 anchor → asset 映射反查，退路是直接按资产 id 查。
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

/**
 * 把方案里的素材语义角色映射成 provider 请求里的引用角色。
 *
 * 只映射 provider 认识的五种角色；其余（如场景、道具类的静态参考）一律按 `identity_ref` 发，
 * 即这些素材在请求里都算身份参考图。
 */
function roleForSnapshot(
  role: string,
): "identity_ref" | "first_frame" | "last_frame" | "reference_video" | "reference_audio" {
  if (role === "first_frame") return "first_frame";
  if (role === "last_frame") return "last_frame";
  if (role === "motion_reference") return "reference_video";
  if (role === "voice" || role === "audio_follow" || role === "narration") return "reference_audio";
  return "identity_ref";
}

/**
 * 按项目所属 owner 找能执行冻结 profile 的已启用 provider。
 *
 * 按已启用配置的顺序取第一个匹配的：配置里必须能找到同 id 的 provider 定义，且定义里要有
 * kind 为 `video`、`modelName` 等于 `profile.modelId` 的模型。找不到返回 null，调用方据此失败。
 * 凭证在这一步从配置解析（个人连接或系统连接），不在这里落任何状态。
 */
function resolveVideoProvider(db: MarkArtLandDb, projectId: string, profile: CapabilityProfile) {
  const ownerId = resolveOwnerIdForProject(db, projectId);
  const configs = enabledProviderConfigsForOwner(db, ownerId);
  // 按 owner 取定义（D-005）：个人连接只要声明了同一个视频模型，就能满足冻结的能力 profile，
  // 与内置 provider 同等对待。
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

/**
 * 按冻结快照向 provider 提交一次视频生成，成功时返回落盘后的媒体。
 *
 * 流程：校验快照与 profile → 解析素材路径 → 找 provider → 把快照转成 provider intent →
 * 按 transport 分支提交（vendor 直连 / ComfyUI / generic async）→ 下载或直接取本地文件 →
 * 算内容哈希并组装 `GeneratedMedia`。
 *
 * 失败与重试分类（D-021）：快照或 profile 不可用、素材路径缺失、没有匹配的 provider 都是
 * `reference_unavailable`；快照转不成 intent 是 `invalid_input` 且不可恢复（改参数没用）；
 * provider 侧异常统一包成 `reference_unavailable` 且 `recoverable: true`——是否重试由上游决定，
 * 本函数自己不重试。取消在提交前与提交后各查一次；下载/落盘步骤另把 `ctx.signal` 传下去自行中止。
 * 已提交但随后被取消时不回滚远端任务，靠回执让它可被后续步骤接管。
 */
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
    // provider 的时长参数按秒算：优先用冻结的 providerDurationSec，没有就把目标时长（毫秒）
    // 四舍五入到秒并至少 1 秒，避免出现 0 秒的非法请求。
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
  // 副作用检查点（D-006）：一旦观察到取消，就不再启动后续任何阻塞步骤（提交、下载、落盘）。
  const aborted = () => ctx.signal?.aborted ?? false;
  if (aborted()) return fail("cancelled before the provider submit");
  let accepted = false;
  const onSubmitted = (remoteHandle: string) => {
    accepted = true;
    ctx.onSubmitted?.(remoteHandle);
  };
  try {
    let storedPath: string;
    if (isVendorVideoTransport(provider.def.transport)) {
      // 缺省值只兜 provider 的必填：时长 5 秒、720p、16:9；正常路径上 intent 一定带齐这三项。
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
          // 回执在任何轮询/下载之前就落盘，崩溃后重试能看到这次已受理的提交（D-006）。
          onSubmitted,
        },
      );
      if (aborted()) return fail("cancelled after the provider submit");
      storedPath = await storeRemoteAsset(db, remote, "videos", ctx.signal, [
        new URL(providerBaseUrl(provider.def, provider.config, provider.model)).origin,
      ]);
    } else if (provider.def.transport === "comfyui") {
      // 工作流必须是 profile 里绑定的那一个（来自管理员设置的默认视频模型绑定），
      // 并用随快照冻结的 hash 校验；不能用「最近注册的工作流」（D-004）。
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
        onSubmitted,
      );
      if (aborted()) return fail("cancelled after the provider submit");
      storedPath = remote;
    } else if (provider.def.transport === "generic_async_job") {
      // generic 模板走统一的 async job 传输：先按模型声明的输入契约投影 intent，
      // 投影不通过（缺参数、角色不支持）就直接失败且不可恢复，不发送半份请求。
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
      // 在非幂等 POST 之前先持久化未知状态；即使进程死在响应或回执写入之间也不能重发。
      ctx.onSubmitting?.();
      const remote = await runAsyncJobTransport(
        transport,
        {
          model: provider.model.modelName,
          ...projected.payload,
        },
        { signal: ctx.signal, onSubmitted },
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
    // 内容哈希按落盘后的字节算：远端 URL 的内容可能已变，哈希必须对应本地这份文件。
    try {
      const bytes = await readFile(localPath);
      contentHash = createHash("sha256").update(bytes).digest("hex");
    } catch {
      return fail("provider result was not persisted as a readable local media file", {
        location: storedPath,
      });
    }
    // 宽高与 fps 留 null：这里不知道成片真实参数，只有时长按冻结的目标时长回填。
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
    if (
      !accepted &&
      provider.def.transport === "generic_async_job" &&
      isAsyncJobSubmissionRejected(error)
    ) {
      ctx.onSubmissionRejected?.();
    }
    return fail(
      `provider generation failed: ${error instanceof Error ? error.message : String(error)}`,
      {},
    );
  }
}

/**
 * 执行上下文：随服务一起传下去，让每个阻塞步骤都可取消、每次远端提交都留下回执（D-006）。
 */
export interface ProductionExecutionContext {
  /** 任务的中止信号；一旦已中止，端口不再启动新的阻塞步骤。 */
  signal?: AbortSignal;
  /** provider 接受提交时立刻回调，参数是远端 job id/句柄；用于落一份崩溃后可见的回执。 */
  onSubmitted?: (remoteHandle: string) => void;
  /** generic POST 之前持久化未知状态；失败必须在发送前中止。 */
  onSubmitting?: () => void;
  /** 只有明确未受理的响应允许清除本次未知提交标记。 */
  onSubmissionRejected?: () => void;
}

/**
 * 给一个项目装配生产服务端口。
 *
 * `execution` 里的取消信号与回执回调会带进提交路径；这里不创建任务、不改任务状态，
 * 端口只负责把输入变成输出，重试与状态推进由调用方（生产运行的操作处理器）负责。
 */
export function createProductionWorkerServices(
  db: MarkArtLandDb,
  projectId: string,
  execution: ProductionExecutionContext = {},
): ProductionServices {
  const ctx = execution;
  return {
    // 规划走单独的 C 入口（命令/agent），worker 运行时里没有它。保留端口并显式失败，
    // 是为了不让调用方把「没有规划器」当成一份假补丁继续往下走。
    planSkillRunner: async () =>
      productionError(
        "reference_unavailable",
        "production planning skill is not available in the worker runtime",
        { recoverable: true },
      ),
    // 提交方案补丁：先读 `baseRevision` 那一版，提交时再按补丁自带的版本号做冲突检查。
    // 冲突返回 `stale_revision`（可重试性跟随 `committed.retryable`），其他错误归 `invalid_input`。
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
      // 缺素材的条目（`anchorId` 为空）就是待补的缺口：有 profile（部署本来就能合成）时忽略缺口，
      // 照常校验 manifest 并按 `ready` 返回；没有 profile 时才返回 `gaps`，让上游先解决素材。
      const gaps = prepared.value.requestedMaterials
        .filter((item) => !item.anchorId)
        .map((item) => ({ semanticRole: item.semanticRole, subjectId: null, reason: item.prompt }));
      if (gaps.length > 0 && input.profile === null) return productionOk({ status: "gaps", gaps });
      const checked = validateMaterialManifest(manifest);
      if (!checked.ok) return checked;
      return productionOk({ status: "ready", manifest: checked.value });
    },
    // 把素材清单与切片编译成冻结的生成快照；`slice` 缺省时按组现算。
    // provider 包用动态 `import` 引入：本模块顶层没有它的静态依赖。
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
    // 质检：需要冻结快照（不可恢复的 `invalid_input`）和已落盘的媒体（`reference_unavailable`，
    // 可重试——媒体可能只是还没写完）。方案优先用调用方已经读出的那份。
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
    // 修复规划：同样要求冻结快照；方案按快照里的 `planRef` 读指定修订，不读最新版。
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
    // 合成交付物：必须有已规划的交付时间线与媒体选择；两者缺一都失败（可重试，可能是上游还没算完）。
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

/**
 * 解析执行快照的 JSON 文本。
 *
 * 解析不了、不是对象（`null`、数字、数组）都返回 undefined 表示「没有快照」，不抛错；
 * 返回值只做了浅校验，字段是否齐备由各端口自己 `safeParse`。
 */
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
 * 为一个项目解析生产执行用的能力 profile；取第一个「已启用且有视频模型」的 provider。
 *
 * ComfyUI provider 必须能解析出绑定的工作流，否则返回 null；其他 transport 不需要工作流。
 * 返回 null 表示没有可用视频 provider：`prepare_materials` 会返回 `gaps` 而不是 `ready`，
 * 生成与质检端口因缺 profile 直接失败（带类型的错误，不是静默降级）。
 *
 * 工作流取管理员默认视频模型绑定指向的那一个（`modelBindings` 的 kind=video、slot=default），
 * 不是「最近注册的工作流」（D-004）。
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

/**
 * 匹配 ComfyUI 的绑定模型名 `comfyui-<模板 id>:<workflow 行 id>`，取出第二段作为工作流 id。
 * 命名格式由默认视频模型绑定的写入方决定，改格式要同时改这里。
 */
const COMFY_MODEL_WORKFLOW_RE = /^(comfyui-[a-z0-9-]+):(.+)$/;

/** 管理员全局默认视频模型绑定指向的 workflow 行；返回它的 id 与内容 hash。 */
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
  // 绑定必须属于 comfyui：其他 provider 的视频模型不用工作流。项目级绑定不参与（上面已限定 projectId 为空）。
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

/**
 * 把一条已启用的视频模型映射成冻结的能力 profile。
 *
 * 映射按模型的 `promptFormat` 分档：`minimax_h3_reference` 只支持 reference 模式并走 `h3_rewrite`
 * 提示词阶段，`ltx_paragraph` 只支持 text，其余按 text/first/last/first_last/reference 全支持。
 * ComfyUI 时把绑定的工作流 id 与内容 hash 一起写进 profile（D-004），hash 随每次执行快照冻结。
 *
 * 约束值刻意宽松：内置模型的参数描述的是旧直连路径，不是适配后的生产工作流，
 * 收紧的 profile 会静默拒掉合法方案（过渡期接缝，等 D-004 的冻结绑定落地后替换）。
 */
function videoModelToCapabilityProfile(
  definition: ProviderDef,
  model: Extract<ProviderDef["models"][number], { kind: "video" }>,
  workflow: { id: string; hash: string } | null,
): CapabilityProfile {
  const isComfy = definition.transport === "comfyui";
  // 参考图上限取模型值与 9 的较大者：过渡期宁可放宽。
  const maxReferenceImages = Math.max(model.maxReferenceImages, 9);
  return {
    profileId: `prof_${model.modelName}`,
    profileVersion: 1,
    provider: definition.id,
    // service 决定下游按哪套请求语义编译：本地工作流 / generic 模板各自成一路，
    // 其余 transport（四家 vendor 直连）当前统一标成 `minimax_h3_v2`。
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
      // 时长下限 1 秒；provider 侧是否存在更短的合法档位未核实。
      minDurationMs: 1000,
      // 最长取「模型声明的最长时长（秒 → 毫秒）」与 5 分钟（300_000 ms）的较大者；模型没声明档位时按 5 秒。
      maxDurationMs: Math.max(
        model.durations.length > 0 ? Math.max(...model.durations) * 1000 : 5000,
        300_000,
      ),
      maxImages: maxReferenceImages,
      // 生产视频生成不接收参考视频与参考音频。
      maxVideos: 0,
      maxAudios: 0,
      maxTotalReferences: maxReferenceImages,
      audio: model.supportsAudio ? "optional" : "none",
      // 在模型声明的分辨率之外固定补上这几档；`auto` 表示交给 provider 决定。
      resolutions: [...new Set([...model.resolutions, "768P", "2K", "720p", "1080p", "auto"])],
      // 画幅取值域：项目可选的五种比例加 `adaptive`（由 provider 自适应）。
      aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "adaptive"],
    },
    exclusiveModePairs: [],
    // 工作流绑定来自管理员默认视频模型绑定，内容 hash 随每次执行快照一起冻结（D-004）。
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
