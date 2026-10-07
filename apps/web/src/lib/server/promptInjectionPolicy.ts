/**
 * 生成派发时的提示词注入策略：把项目风格锚点、画幅、分辨率、连续性材料与目标对象的提示词
 * 合成一份 `GenerationIntent`，并统一 Agent 回合的项目上下文。
 *
 * 数据通道：项目/资产/分镜/流程行（读）→ 本模块 → 任务 payload 或 Agent system prompt → provider。
 * 边界：本模块不调 LLM、不写库、不投递任务；提示词正文的创作归 `promptGeneration.ts`（模板归口），
 * 本模块只在派发时刻补齐风格与引用，并清洗旧提示词里遗留的错误画幅指令。
 * 不变量：
 *   1. 画幅按目标类型分叉：`asset`/`derived_asset` 由 `assetSheetAspectForType` 定为 16:9，
 *      `image_flow` 优先用行上的显式值、缺省时退回项目画幅，`storyboard` 与视频用项目画幅。
 *      正向风格锚点对全部出图目标（非视频）注入。
 *   2. 注入是幂等的：`appendPhraseOnce` 保证同一锚点不会因重复派发被拼两次。
 * 历史：2026-09-05 图片派发既不校验 `assets.prompt` 是否已被标准服务授权、也不给基础资产注入
 * 质量锁锚点，角色图丢三视图结构且风格漂移 → 本模块加 `structuredAssetPrompt` 兜底；见
 * docs/fixlog/20260905-角色三视图与风格锚定丢失.md。
 */
import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  imageFlows,
  mediaAssetVersions,
  mediaCandidates,
  projects,
  storyboards,
} from "@markartland/db";
import {
  type AssetMentionCatalogItem,
  type GenerationIntent,
  GenerationIntentSchema,
  type IntentMaterial,
  type MaterialRef,
  type StoryboardAssetRef,
  assetSheetAspectForType,
  compileStoryboardImagePrompt,
  composeStoryboardImagePrompt,
  normalizeResolution,
  stripNegationClauses,
} from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import {
  type AgentRecallContext,
  type BuildAgentRecallContextInput,
  buildAgentRecallContext,
} from "./agentRecallContext";
import { type AssetGenerationPlan, planAssetGeneration } from "./assetGenerationPolicy";
import { compileAssetImagePrompt, isArtManualAssetType, promptLooksPolished } from "./assetPrompt";
import {
  type CompiledContinuityMaterials,
  compileContinuityMaterials,
} from "./continuityMaterialCompiler";
import { resolveStoryboardContinuityMaterial } from "./continuityResolver";
import {
  type DomainResult,
  type OperationContext,
  createOperationContext,
  domainFailure,
  domainSuccess,
} from "./dataObjects/contracts";
import { contentHashForLocation } from "./mediaContentHash";
import { buildProjectTurnContext } from "./projectContext";
import { artStyleAnchors, projectVideoRatio } from "./styleManual";

/** 图片派发的四类目标；视频轨不在这里，走 `buildGenerationEnvelope` 的 `"video"` 分支。 */
export type GenerationTargetKind = "asset" | "derived_asset" | "storyboard" | "image_flow";

/** 调用方所在页面的上下文，拼进 Agent 的 `[SYSTEM SURFACE CONTEXT]`，让 Agent 知道用户当前停在哪一页。 */
export type ProjectSurfaceContext = {
  /** 页面阶段，必填；值原样展示给模型，不做枚举校验。 */
  stage: string;
  /** 前端路由，例如 `/p/prj_1/production`。 */
  route?: string;
  /** 当前页签，例如 `storyboards`。 */
  activeTab?: string;
  /** 用户选中的分集 id（`scriptEpisodes` 主键）。 */
  scriptEpisodeId?: string;
};

/** 一次生成要注入的策略值；`null` 表示该项目没有对应的风格包或值。 */
export type GenerationEnvelope = {
  /** 画像正向质量锁锚点；null = 没有匹配的风格包。 */
  positiveStyle: string | null;
  /** 负向模板；只有接受 negative prompt 的 provider 用得上，null 语义同上。 */
  negativeStyle: string | null;
  /** 画幅；null = 目标未指定（图片目标由 `assetSheetAspectForType` 兜底，视频取项目画幅）。 */
  aspect: string | null;
  /** 已归一化的分辨率档位；未知值经 `normalizeResolution` 落到默认档。 */
  resolution: string | null;
  /** 是否把 `positiveStyle` 拼进提示词：除视频外的全部图片目标为 true。 */
  injectPositiveStyle: boolean;
};

/** {@link buildProjectAgentTurnContext} 的重载入参：按会话要求拉取召回文本及其预算元数据。 */
export interface ProjectAgentTurnRecallInput
  extends Omit<BuildAgentRecallContextInput, "projectId"> {
  /** 操作上下文；`projectId` 由调用参数注入，不从这里取，避免两处不一致。 */
  operation: Omit<OperationContext, "projectId">;
}

/** 带召回的回合上下文；`text` 是最终拼好的 system 文本，`recall` 给调用方做预算审计。 */
export interface ProjectAgentTurnContextResult {
  text: string;
  recall: AgentRecallContext;
}

/**
 * 不请求召回时的重载：返回纯文本，且与旧契约逐字节一致——各 Agent HTTP 路由共用它，
 * 所以这里不能顺手加格式。
 */
export function buildProjectAgentTurnContext(
  db: MarkArtLandDb,
  projectId: string,
  surface?: ProjectSurfaceContext,
): string;
/**
 * 带召回的重载：把召回文本接在项目/页面上下文之后，并回传确定性的预算元数据；
 * 调用方按 `ok` 判分支，参数非法或无召回内容都以 `DomainResult` 表达，不抛异常。
 */
export function buildProjectAgentTurnContext(
  db: MarkArtLandDb,
  projectId: string,
  surface: ProjectSurfaceContext | undefined,
  recall: ProjectAgentTurnRecallInput,
): DomainResult<ProjectAgentTurnContextResult>;
export function buildProjectAgentTurnContext(
  db: MarkArtLandDb,
  projectId: string,
  surface?: ProjectSurfaceContext,
  recall?: ProjectAgentTurnRecallInput,
): string | DomainResult<ProjectAgentTurnContextResult> {
  const projectContext = buildProjectTurnContext(db, projectId);
  // 不传 surface/recall 时直接回项目上下文，不拼接任何东西：老调用方（Agent route）按此契约逐字节消费。
  if (!surface && !recall) return projectContext;
  let baseContext = projectContext;
  if (surface) {
    const lines = [
      // 首个空串保证与上一段之间空一行，模型更容易把两个 SYSTEM 段分开。
      "",
      "[SYSTEM SURFACE CONTEXT]",
      `- stage: ${surface.stage}`,
      surface.route ? `- route: ${surface.route}` : null,
      surface.activeTab ? `- active tab: ${surface.activeTab}` : null,
      surface.scriptEpisodeId ? `- selected scriptEpisodeId: ${surface.scriptEpisodeId}` : null,
    ].filter((line): line is string => typeof line === "string");
    baseContext = `${projectContext}\n${lines.join("\n")}`;
  }
  if (!recall) return baseContext;

  let operation: OperationContext;
  try {
    // projectId 以参数为准覆盖传入值：调用方只持有「除 projectId 外」的上下文，避免两处不一致。
    operation = createOperationContext({ ...recall.operation, projectId });
  } catch (error) {
    return domainFailure(
      "invalid_input",
      error instanceof Error ? error.message : "Invalid recall operation context",
    );
  }
  const recallContext = buildAgentRecallContext(db, operation, {
    projectId,
    sessionId: recall.sessionId,
    ...(recall.episodeId === undefined ? {} : { episodeId: recall.episodeId }),
    ...(recall.tokenBudget === undefined ? {} : { tokenBudget: recall.tokenBudget }),
    ...(recall.archive === undefined ? {} : { archive: recall.archive }),
  });
  if (!recallContext.ok) return recallContext;
  return domainSuccess({
    // 召回文本接在项目/页面段之后，空召回不留下多余的空白段。
    text: recallContext.value.text ? `${baseContext}\n\n${recallContext.value.text}` : baseContext,
    recall: recallContext.value,
  });
}

/**
 * 解析一次生成要注入的策略值：风格锚点取项目风格包，画幅与分辨率按目标类型分叉。
 *
 * 画幅：显式传入的 `target.aspect` 优先；资产与衍生资产返回 `null`，由
 * `assetSheetAspectForType` 在目标分支里定，避免这里再抄一份资产画幅契约；其余目标取项目画幅。
 * 分辨率：目标自带值优先，否则取项目图片质量，经 `normalizeResolution` 落到已知档位。
 * 纯读、无副作用；风格包缺失时正负锚点为 `null`，调用方按「没锚点」处理。
 */
export function buildGenerationEnvelope(
  db: MarkArtLandDb,
  projectId: string,
  targetKind: GenerationTargetKind | "video",
  target?: { aspect?: string | null; resolution?: string | null },
): GenerationEnvelope {
  const anchors = artStyleAnchors(db, projectId);
  return {
    positiveStyle: anchors.positive,
    negativeStyle: anchors.negative,
    aspect:
      target?.aspect ??
      (targetKind === "asset" || targetKind === "derived_asset"
        ? null
        : projectVideoRatio(db, projectId)),
    resolution: normalizeResolution(target?.resolution ?? projectImageQuality(db, projectId)),
    // 质量锁锚点是唯一能确定性兜住风格漂移的层，必须覆盖每个出图目标，不能只给
    // storyboard/image_flow：角色/道具/场景基础资产定义了后来被衍生资产与分镜（经 identity_ref
    // 材料）引用的身份，把它们排除在外等于让一致性只靠一次自由文本 LLM 调用。视频不拼这段——
    // 视频提示词有自己的视觉风格标签行（`artStyleVideoTags`）。
    injectPositiveStyle: targetKind !== "video",
  };
}

/**
 * 连续性材料投影到旧 `GenerationIntent` 角色集合时的诊断项。旧意图只有
 * `identity_ref`/`style_ref`/`first_frame`/`last_frame` 四类，场景与道具没有对应槽位，
 * 投影必然丢语义，这里把丢了什么显式报出来，供 UI 与快照留存。
 */
export interface ImageMaterialProjectionDiagnostic {
  /**
   * `legacy_projection`：拿不到规范连续性，回退到目标的旧材料；
   * `semantic_role_projected`：场景/道具被压成 `identity_ref`；
   * `text_material_not_transportable`：规范证据是文本，旧传输层没有承载槽位；
   * `continuity_compilation_unavailable`：连续性编译失败，按降级继续。
   */
  code:
    | "legacy_projection"
    | "semantic_role_projected"
    | "text_material_not_transportable"
    | "continuity_compilation_unavailable";
  /** 涉及的规范材料 id；按 code 可能缺失。 */
  materialId?: string;
  /** 规范语义角色（`scene`/`prop`/`identity` 等），说明丢的是哪一类语义。 */
  semanticRole?: string;
  /** 给排查用的英文诊断短句；不进用户界面。 */
  message: string;
}

/** 一次图片生成请求：最终意图 + 规范连续性（可能为 null）+ 投影诊断。 */
export interface CompiledImageGenerationIntent {
  intent: GenerationIntent;
  /** 编译成功时的规范材料清单；`null` = 这个目标没有规范连续性可用。 */
  continuity: CompiledContinuityMaterials | null;
  /** 投影到旧角色集合时的损失记录；空数组表示没有降级。 */
  projectionDiagnostics: ImageMaterialProjectionDiagnostic[];
}

/** 编译一次图片生成请求的输入；四类目标共用。 */
export interface CompileImageGenerationInput {
  projectId: string;
  targetKind: GenerationTargetKind;
  /** 目标行 id，与 `targetKind` 一起定位对象；跨项目的 id 一律当作找不到。 */
  targetId: string;
  /** 编辑指令（用户改动描述）；非空时会把当前图提升为 `identity_ref` 并拼在提示词末尾。 */
  instruction?: string;
  /** Admission 结果，由资产 route 冻结进任务 payload；缺省时按现有行推断。 */
  generationPlan?: AssetGenerationPlan;
  /** worker 在计费/提交前置为 true：连续性编译失败直接抛错，不再降级；旧 UI 调用方可以省略。 */
  strictContinuity?: boolean;
  /**
   * 分镜图提示词方言。`qwen_compose` 给 Qwen-Image 2.1 的 t2i / compose 档位：写 `Picture N is …` 前言、
   * 丢掉「画面事实」倾倒行、剔除对字幕 / 水印的否定句（含风格锚点里的 `no subtitles…`）。
   * 缺省 `legacy` 保持 `@图N 为…` 标签与原文，给其他 provider 用。
   */
  imagePromptDialect?: "legacy" | "qwen_compose";
}

/**
 * 取目标当前选中的图片候选及其内容 hash；没有选中项或选中项多于一个时返回 `null`。
 *
 * 只在 `asset`/`derived_asset` 上查；多选中视为状态不干净，宁可返回 `null`（调用方退回
 * 行上的图片路径），也不猜哪一张是基准。
 */
function selectedCandidate(
  db: MarkArtLandDb,
  projectId: string,
  targetKind: "asset" | "derived_asset",
  targetId: string,
): { candidateId: string | null; contentHash: string | null } | null {
  const candidates = db
    .select({ id: mediaCandidates.id, filePath: mediaCandidates.filePath })
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, projectId),
        eq(mediaCandidates.targetKind, targetKind),
        eq(mediaCandidates.targetId, targetId),
        eq(mediaCandidates.mediaKind, "image"),
        eq(mediaCandidates.selected, true),
      ),
    )
    .all();
  if (candidates.length !== 1) return null;
  const candidate = candidates[0];
  if (!candidate) return null;
  return {
    candidateId: candidate.id,
    contentHash: contentHashForLocation(db, candidate.filePath),
  };
}

/**
 * 推断目标的资产生成计划（admission 结果缺省时的兜底）。
 *
 * 只对 `asset`/`derived_asset` 且类型是角色/场景/道具的对象成立；衍生资产借基础资产的
 * `structured` 与类型，因为它自己没有 visualSpec。计划解析失败返回 `null`——调用方据此
 * 放弃规范连续性，而不是拿半个计划继续。
 */
function inferredAssetGenerationPlan(
  db: MarkArtLandDb,
  input: CompileImageGenerationInput,
): AssetGenerationPlan | null {
  if (input.generationPlan) return input.generationPlan;
  if (input.targetKind !== "asset" && input.targetKind !== "derived_asset") return null;
  if (input.targetKind === "asset") {
    const row = db
      .select()
      .from(assets)
      .where(and(eq(assets.projectId, input.projectId), eq(assets.id, input.targetId)))
      .get();
    if (!row || !["character", "scene", "prop"].includes(row.type)) return null;
    const current = row.generatedImagePath ?? row.referenceImagePath ?? row.filePath;
    const canonical =
      selectedCandidate(db, input.projectId, "asset", row.id) ??
      (current ? { candidateId: null, contentHash: contentHashForLocation(db, current) } : null);
    const planned = planAssetGeneration({
      asset: {
        id: row.id,
        type: row.type as "character" | "scene" | "prop",
        structured: row.structured,
      },
      canonicalImage: canonical,
    });
    return planned.ok ? planned.value : null;
  }
  const row = db
    .select()
    .from(derivedAssets)
    .where(and(eq(derivedAssets.projectId, input.projectId), eq(derivedAssets.id, input.targetId)))
    .get();
  if (!row) return null;
  const base = db
    .select()
    .from(assets)
    .where(and(eq(assets.projectId, input.projectId), eq(assets.id, row.baseAssetId)))
    .get();
  if (!base || !["character", "scene", "prop"].includes(base.type)) return null;
  const current = row.generatedImagePath ?? row.referenceImagePath;
  const canonical =
    selectedCandidate(db, input.projectId, "derived_asset", row.id) ??
    (current ? { candidateId: null, contentHash: contentHashForLocation(db, current) } : null);
  const planned = planAssetGeneration({
    asset: {
      id: row.id,
      type: base.type as "character" | "scene" | "prop",
      structured: base.structured,
    },
    canonicalImage: canonical,
  });
  return planned.ok ? planned.value : null;
}

/**
 * 为目标编译规范连续性材料：分镜走共享 resolver 解析引用，资产/衍生资产要先有生成计划，
 * `image_flow` 没有连续性概念、固定返回 `null`。返回 `null` 表示「这个目标本就没有」，
 * 编译失败由 `DomainResult` 的 `ok: false` 表达，两者不能混。
 */
function compileTargetContinuity(
  db: MarkArtLandDb,
  input: CompileImageGenerationInput,
): ReturnType<typeof compileContinuityMaterials> | null {
  if (input.targetKind === "image_flow") return null;
  if (input.targetKind === "storyboard") {
    return compileContinuityMaterials(db, {
      projectId: input.projectId,
      target: { kind: "storyboard", id: input.targetId },
    });
  }
  const generationPlan = inferredAssetGenerationPlan(db, input);
  if (!generationPlan) return null;
  return compileContinuityMaterials(db, {
    projectId: input.projectId,
    target: { kind: input.targetKind, id: input.targetId, generationPlan },
  });
}

/**
 * 把规范语义角色映射回旧意图的四个角色；没有对应槽位的返回 `null`。
 *
 * 场景与道具都归到 `identity_ref`（旧意图没有 scene/prop 槽位，投影损失由
 * `semantic_role_projected` 诊断记下），风格类角色在旧意图里是 `style_ref`。
 */
function legacyRole(material: MaterialRef): IntentMaterial["role"] | null {
  if (material.semanticRole === "identity") return "identity_ref";
  if (material.semanticRole === "style") return "style_ref";
  if (material.semanticRole === "first_frame") return "first_frame";
  if (material.semanticRole === "last_frame") return "last_frame";
  if (material.semanticRole === "scene" || material.semanticRole === "prop") return "identity_ref";
  return null;
}

/**
 * 把规范材料清单投影成旧 `GenerationIntent.material`，并记录投影损失。
 *
 * 文本材料没有媒体槽位、语义角色没有对应槽位，这类材料不会出现在结果里，只在 `diagnostics`
 * 留一条；有 `assetId` 的材料顺带带上资产名做 `label`，方便模型按名字引用。
 */
function projectContinuityForLegacyTransport(
  db: MarkArtLandDb,
  compiled: CompiledContinuityMaterials,
): {
  material: IntentMaterial[];
  diagnostics: ImageMaterialProjectionDiagnostic[];
} {
  const material: IntentMaterial[] = [];
  const diagnostics: ImageMaterialProjectionDiagnostic[] = [];
  for (const reference of compiled.manifest.materials) {
    const value = compiled.locations[reference.materialId];
    if (!value) {
      if (reference.modality === "text") {
        diagnostics.push({
          code: "text_material_not_transportable",
          materialId: reference.materialId,
          semanticRole: reference.semanticRole,
          message: "canonical text evidence remains in the manifest and has no legacy media slot",
        });
      }
      continue;
    }
    const role = legacyRole(reference);
    if (!role) continue;
    if (reference.semanticRole === "scene" || reference.semanticRole === "prop") {
      diagnostics.push({
        code: "semantic_role_projected",
        materialId: reference.materialId,
        semanticRole: reference.semanticRole,
        message: `${reference.semanticRole} is projected to identity_ref only at the legacy transport boundary`,
      });
    }
    let label: string | undefined;
    if (reference.assetId) {
      label =
        db.select({ name: assets.name }).from(assets).where(eq(assets.id, reference.assetId)).get()
          ?.name ??
        db
          .select({ name: derivedAssets.name })
          .from(derivedAssets)
          .where(eq(derivedAssets.id, reference.assetId))
          .get()?.name;
    }
    material.push({ role, value, ...(label ? { label } : {}) });
  }
  return { material, diagnostics };
}

/**
 * 编译一次图片生成请求：解析目标 → 取规范连续性 → 套项目风格/画幅/分辨率 → 投影到旧意图。
 *
 * 顺序固定：连续性先于目标解析（分镜的 `@图N` 引用表要用到材料清单），风格锚点在目标提示词之后
 * 拼一次而不覆盖原文，编辑指令放最后。只读，不写库、不调 provider。
 *
 * 失败语义：`strictContinuity` 为真时连续性编译失败直接抛 `Error(continuityResult.code)`；
 * 图片 worker 就是这么调的（`strictContinuity: targetKind !== "image_flow"`），抛错发生在
 * 计费派发之前，等于硬失败。为假时记 `continuity_compilation_unavailable` 诊断并按旧材料继续。
 * 目标行不存在时抛 `Error("... not found: <id>")`；跨项目 id 与不存在同处理。
 */
export function compileImageGenerationRequest(
  db: MarkArtLandDb,
  input: CompileImageGenerationInput,
): CompiledImageGenerationIntent {
  const continuityResult = compileTargetContinuity(db, input);
  let continuity: CompiledContinuityMaterials | null = null;
  const projectionDiagnostics: ImageMaterialProjectionDiagnostic[] = [];
  if (continuityResult) {
    if (continuityResult.ok) continuity = continuityResult.value;
    else if (input.strictContinuity) throw new Error(continuityResult.code);
    else {
      projectionDiagnostics.push({
        code: "continuity_compilation_unavailable",
        message: `${continuityResult.code}: ${continuityResult.message}`,
      });
    }
  }
  const composeDialect = input.imagePromptDialect === "qwen_compose";
  const target = imageIntentTarget(
    db,
    input.projectId,
    input.targetKind,
    input.targetId,
    continuity,
    composeDialect,
  );
  const envelope = buildGenerationEnvelope(db, input.projectId, input.targetKind, {
    aspect: target.aspect,
    resolution: target.resolution,
  });
  // 合成方言下风格锚点里的 `no subtitles, no captions…` 也要剔除：cfg 1.0 时负向不起作用，
  // 正向文本里提到字幕反而会被画出来（2026-10-07）。
  const positiveStyle =
    composeDialect && input.targetKind === "storyboard" && envelope.positiveStyle
      ? stripNegationClauses(envelope.positiveStyle)
      : envelope.positiveStyle;
  const basePrompt = envelope.injectPositiveStyle
    ? appendPhraseOnce(target.prompt, positiveStyle)
    : target.prompt;
  const instruction = input.instruction?.trim() ?? "";
  const text = instruction ? [basePrompt, instruction].filter(Boolean).join("\n\n") : basePrompt;
  const projected = continuity ? projectContinuityForLegacyTransport(db, continuity) : null;
  if (projected) projectionDiagnostics.push(...projected.diagnostics);
  // image_flow 本来就没有规范连续性，不该报「回退到旧材料」；其余目标没有 continuity 才算降级。
  else if (input.targetKind !== "image_flow") {
    projectionDiagnostics.push({
      code: "legacy_projection",
      message: "canonical continuity was unavailable; legacy target material was retained",
    });
  }
  const targetMaterial = projected?.material ?? target.material;
  // 编辑指令默认就是围绕当前图改：把当前图提到最前的 identity_ref，再去重，
  // 免得同一张图既在材料里又在首位出现两次。
  const material =
    instruction && target.currentImage
      ? [
          { role: "identity_ref" as const, value: target.currentImage },
          ...targetMaterial.filter(
            (ref) => !(ref.role === "identity_ref" && ref.value === target.currentImage),
          ),
        ]
      : targetMaterial;
  // 同一角色 + 同一路径可能来自不同来源，按 role+value 去重保留首次出现的顺序。
  const dedupedMaterial = material.filter(
    (ref, index, refs) =>
      refs.findIndex(
        (candidate) => candidate.role === ref.role && candidate.value === ref.value,
      ) === index,
  );

  const intent = GenerationIntentSchema.parse({
    modality: "image",
    content: { text, negative: envelope.negativeStyle ?? "" },
    aspect: envelope.aspect,
    resolution: envelope.resolution,
    material: dedupedMaterial,
  });
  return { intent, continuity, projectionDiagnostics };
}

/**
 * 兼容包装：只回 `GenerationIntent`，供按旧契约消费意图的调用方与测试用。
 *
 * 需要规范连续性材料或投影诊断的调用方走 {@link compileImageGenerationRequest}——
 * worker 的图片派发路径已经用它。
 */
export function compileImageGenerationIntent(
  db: MarkArtLandDb,
  input: CompileImageGenerationInput,
): GenerationIntent {
  return compileImageGenerationRequest(db, input).intent;
}

/**
 * 取项目的图片质量档；项目行不存在返回 `null`，由 `normalizeResolution` 落到默认档位。
 */
function projectImageQuality(db: MarkArtLandDb, projectId: string): string | null {
  return (
    db
      .select({ imageQuality: projects.imageQuality })
      .from(projects)
      .where(eq(projects.id, projectId))
      .get()?.imageQuality ?? null
  );
}

/**
 * 把 `phrase` 追加到提示词末尾，已经包含则原样返回（幂等）；空 `phrase` 只做 trim。
 *
 * 用逗号连接是为了兼容既有 provider 的提示词风格；同一个锚点重复派发时不会越拼越长。
 */
function appendPhraseOnce(prompt: string, phrase: string | null): string {
  const cleanPrompt = prompt.trim();
  const cleanPhrase = phrase?.trim();
  if (!cleanPhrase) return cleanPrompt;
  if (cleanPrompt.includes(cleanPhrase)) return cleanPrompt;
  return cleanPrompt ? `${cleanPrompt}, ${cleanPhrase}` : cleanPhrase;
}

/**
 * 派发时刻的结构化兜底：基础资产提示词不像已结构化时，用 `compileAssetImagePrompt` 重新套模板。
 *
 * 这里重复标准服务 `promptGeneration.ts::compilePromptOutput` 的那道结构门，是因为
 * `assets.prompt` 由 `autoEnqueueObjectPrompt` 异步写（best-effort，缺风格 skill/模型时静默跳过），
 * 与同一对象的图片任务没有先后保证；图片派发时 `assets.prompt` 可能还是空或半成品，于是回退到
 * 原始 `description`。不在这里复查，三视图结构就会静默丢掉——正是「同一个项目里有的对象图正常、
 * 有的不正常」的成因。
 *
 * 只覆盖基础资产：衍生资产没有统一形状（服装/表情/姿态/道具派生各不相同），
 * 强行套三视图模板会把单姿态衍生图改坏。
 */
function structuredAssetPrompt(type: string, prompt: string): string {
  if (!isArtManualAssetType(type)) return prompt;
  return promptLooksPolished(type, prompt) ? prompt : compileAssetImagePrompt(type, prompt);
}

/**
 * 清洗旧提示词里的画幅指令：中英文两种写法里的 4:1/3:1/16:4/1:1 一律替换为 16:9，
 * 末尾再确保带一次 `16:9 canvas`。
 *
 * 这些比例来自风格手册里的多视图画布建议，曾被写进 `assets.prompt` 并落库；不改库，
 * 只在发送前替换，否则通用图片模型会按角色表/道具图的宽幅出图（见
 * docs/fixlog/20260623-资产图片比例统一16-9.md）。替换保留原句其余部分，不重写整段提示词。
 */
function normalizeVisualAssetPromptCanvas(prompt: string): string {
  const cleaned = prompt
    .replace(
      /(?:画面比例|画幅|画布)\s*[:：]?\s*(?:建议|默认|固定|强制)?\s*(?:4:1|3:1|16:4|1:1)(?:\s*或\s*(?:4:1|3:1|16:4|1:1))?[^,，。；;\n]*/gi,
      "画面比例 16:9",
    )
    .replace(
      /(?:aspect ratio|canvas)\s*[:：]?\s*(?:4:1|3:1|16:4|1:1)[^,，。；;\n]*/gi,
      "16:9 canvas",
    )
    .trim();
  return appendPhraseOnce(cleaned, "16:9 canvas");
}

/**
 * 按目标类型读目标行，产出提示词、画幅、分辨率、材料与当前图。
 *
 * 四类目标各自的口径：
 * - `asset`：提示词走结构化兜底 + 画幅清洗，画幅由资产类型定；材料为空，当前图是已生成图或参考图。
 * - `derived_asset`：画幅继承基础资产类型，材料带一张基础主图的 `identity_ref`（衍生资产的身份来源）。
 * - `storyboard`：提示词交给 `compileStoryboardImagePrompt` 解析 `@图N`；有规范连续性时引用已进材料清单，
 *   材料留空，否则用旧解析器 `resolveStoryboardContinuityMaterial`。
 * - `image_flow`：提示词与画幅/分辨率都用行上的用户显式值，参考图全部按 `identity_ref` 带出。
 *
 * 行不存在（含 id 属于别的项目）时抛 `Error("... not found: <id>")`；只读。
 */
function imageIntentTarget(
  db: MarkArtLandDb,
  projectId: string,
  kind: GenerationTargetKind,
  id: string,
  continuity: CompiledContinuityMaterials | null,
  composeDialect = false,
): {
  prompt: string;
  aspect: string | null;
  resolution: string | null;
  material: IntentMaterial[];
  currentImage: string | null;
} {
  switch (kind) {
    case "asset": {
      const row = db
        .select()
        .from(assets)
        .where(and(eq(assets.projectId, projectId), eq(assets.id, id)))
        .get();
      if (!row) throw new Error(`Asset not found: ${id}`);
      return {
        prompt: normalizeVisualAssetPromptCanvas(
          // 标准服务的授权可能还没落库，此时只有 `description` 可用，兜底模板在下一层套。
          structuredAssetPrompt(row.type, row.prompt || row.description),
        ),
        aspect: assetSheetAspectForType(row.type),
        resolution: null,
        material: [],
        currentImage: row.generatedImagePath ?? row.referenceImagePath,
      };
    }
    case "derived_asset": {
      const row = db
        .select()
        .from(derivedAssets)
        .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, id)))
        .get();
      if (!row) throw new Error(`Derived asset not found: ${id}`);
      const base = db
        .select({
          type: assets.type,
          name: assets.name,
          generated: assets.generatedImagePath,
          reference: assets.referenceImagePath,
        })
        .from(assets)
        .where(and(eq(assets.projectId, projectId), eq(assets.id, row.baseAssetId)))
        .get();
      // 身份参考图的优先级：衍生资产自己的参考图 > 基础资产已生成图 > 基础资产参考图。
      const baseReference = row.referenceImagePath ?? base?.generated ?? base?.reference ?? null;
      return {
        prompt: normalizeVisualAssetPromptCanvas(row.prompt),
        aspect: assetSheetAspectForType(base?.type ?? "character"),
        resolution: null,
        material: baseReference
          ? [{ role: "identity_ref", value: baseReference, label: base?.name }]
          : [],
        currentImage: row.generatedImagePath ?? baseReference,
      };
    }
    case "storyboard": {
      const row = db
        .select()
        .from(storyboards)
        .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, id)))
        .get();
      if (!row) throw new Error(`Storyboard not found: ${id}`);
      // 有规范材料清单时按它生成 `@图N` 引用表；没有清单就只能留空 refs，由旧材料兜底。
      const refs = continuity
        ? storyboardPromptRefsFromManifest(db, continuity.manifest.materials)
        : [];
      return {
        prompt: (composeDialect ? composeStoryboardImagePrompt : compileStoryboardImagePrompt)({
          prompt: row.visualPrompt,
          refs,
          catalog: assetMentionCatalog(db, row.projectId),
        }).prompt,
        aspect: projectVideoRatio(db, row.projectId),
        resolution: null,
        // 引用已经进了上面的 refs（提示词里的 `@图N`），这里不能重复带材料；没有规范清单时才用旧解析器。
        material: continuity
          ? []
          : resolveStoryboardContinuityMaterial(db, { projectId, storyboardId: id }),
        currentImage: row.imagePath,
      };
    }
    case "image_flow": {
      const row = db
        .select()
        .from(imageFlows)
        .where(and(eq(imageFlows.projectId, projectId), eq(imageFlows.id, id)))
        .get();
      if (!row) throw new Error(`Image flow not found: ${id}`);
      // 该列是 JSON，类型没有保证；不是数组时按空参考列表处理，不让脏值进 intent。
      const references = Array.isArray(row.referenceImagePaths) ? row.referenceImagePaths : [];
      return {
        prompt: row.prompt,
        aspect: row.aspectRatio,
        resolution: row.quality,
        material: references.map((value) => ({ role: "identity_ref", value })),
        currentImage: row.resultImagePath,
      };
    }
  }
}

/**
 * 组装分镜提示词解析 `@图N` 用的资产目录：项目内的基础资产 + 衍生资产。
 *
 * 消费者只把它当 id 与名称的查找表：`@图N` 的序号来自 refs 的 `order`，与目录顺序无关；
 * 唯一受顺序影响的是重名——按名称反查时，目录里靠后的同名项会覆盖靠前的。
 * 衍生资产的类型取自基础资产，取不到时按角色处理，只影响 `@图N` 后面的类型措辞。
 */
function assetMentionCatalog(db: MarkArtLandDb, projectId: string) {
  const base = db.select().from(assets).where(eq(assets.projectId, projectId)).all();
  const baseById = new Map(base.map((row) => [row.id, row]));
  const derived = db
    .select()
    .from(derivedAssets)
    .where(eq(derivedAssets.projectId, projectId))
    .all();
  return [
    ...base.map((row) => ({
      assetId: row.id,
      assetKind: "asset" as const,
      name: row.name,
      type: row.type,
    })),
    ...derived.map((row) => ({
      assetId: row.id,
      assetKind: "derived_asset" as const,
      name: row.name,
      type: baseById.get(row.baseAssetId)?.type ?? "character",
    })),
  ];
}

/**
 * 从规范材料清单里挑出分镜提示词能引用的图片材料，转成 `StoryboardAssetRef`。
 *
 * 只保留有 `assetId` 的图片材料，语义角色限定 scene/identity/prop——风格与首尾帧材料不参与
 * `@图N` 编号；`order` 沿用材料清单里的顺序。资产是基础还是衍生靠一次 `derivedAssets` 查询判定，
 * 这决定提示词里引用的是衍生资产行还是基础资产行。
 */
function storyboardPromptRefsFromManifest(
  db: MarkArtLandDb,
  materials: readonly MaterialRef[],
): StoryboardAssetRef[] {
  return materials.flatMap((material): StoryboardAssetRef[] => {
    if (!material.assetId || material.modality !== "image") return [];
    if (!["scene", "identity", "prop"].includes(material.semanticRole)) return [];
    const derived = db
      .select({ id: derivedAssets.id })
      .from(derivedAssets)
      .where(eq(derivedAssets.id, material.assetId))
      .get();
    return [
      {
        assetId: material.assetId,
        assetKind: derived ? "derived_asset" : "asset",
        order: material.order,
      },
    ];
  });
}
