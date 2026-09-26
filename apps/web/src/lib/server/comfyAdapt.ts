/**
 * 「添加 ComfyUI workflow」的适配层：把上传的 API 格式 workflow 变成可用的本地模型元数据，
 * 并把编译好的操作译成 ComfyUI 的注入值。
 *
 * 数据通道：`comfy_api_files` 里的 workflow JSON → `analyzeComfyWorkflow` 结构探测
 * → 默认文本模型复核 → `ComfyAdaptMeta` 写回同一行；生成时 operationCompiler 产出的
 * `PreparedInvocation` → 本模块 → `applyWorkflowInputs`（`packages/providers`）落到图上。
 * 边界：本模块只做计算与落库，不发 HTTP、不传文件；与 ComfyUI 通信的是 `comfyClient.ts`。
 * 不变量：节点 id 由结构探测得到（节点 `class_type` + 标题正则 + 输入边形状），不写死；
 *   workflow JSON 是外部不可变契约，不得改写（D-011）。
 * 能力断言：`supportsAudio` 一类字段只能取自探测结果或 LLM 复核输出，不得凭 provider 名断言（D-020）。
 */
import { type MarkArtLandDb, comfyApiFiles } from "@markartland/db";
import {
  type ComfyGraph,
  type ComfyInjectValues,
  type ComfyWorkflowMapping,
  analyzeComfyWorkflow,
} from "@markartland/providers";
import type { GenerationMode } from "@markartland/shared";
import type { PreparedInvocation } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { buildRecordingLlmClient, defaultTextModelName } from "./llm";
import { skillSource } from "./skills";

/** 登记一份 workflow 时落库的适配结果；`mapping` 是生成时实际使用的注入点。 */
export interface ComfyAdaptMeta {
  /** workflow 产出的媒体类型，决定它在模型目录里归到图片还是视频。 */
  kind: "image" | "video";
  /** 参考图容量上限，取自探测到的 LoadImage 位数量，LLM 复核可覆盖。 */
  maxReferenceImages: number;
  hasPrompt: boolean;
  hasOutput: boolean;
  /** workflow 有秒数注入点，调用方可以要求指定时长。 */
  durationControllable: boolean;
  supportsAudio: boolean;
  /** null 表示没有识别出来，界面按未知风格处理。 */
  styleFamily: "2d" | "3d" | "realpeople" | null;
  /** 随元数据一起持久化的一句话说明，LLM 复核成功时用模型给的文本。 */
  summary: string;
  /** 确定性的注入点，随适配结果一起持久化，生成时按它注入。 */
  mapping: ComfyWorkflowMapping;
  /** `llm` 表示复核成功，`heuristic` 表示用的是结构探测结果。 */
  source: "heuristic" | "llm";
}

/** 图上带 LTXV 原生音频节点（空 latent 音频、音频 VAE 解码）时算自带音频。 */
function hasNativeAudio(graph: ComfyGraph): boolean {
  return Object.values(graph).some((node) =>
    ["LTXVEmptyLatentAudio", "LTXVAudioVAEDecode"].includes(node.class_type),
  );
}

/** 用结构探测结果直接组装元数据：`source` 固定 `heuristic`，风格留空等 LLM 补。 */
function heuristicMeta(mapping: ComfyWorkflowMapping, graph: ComfyGraph): ComfyAdaptMeta {
  return {
    kind: mapping.kind,
    maxReferenceImages: mapping.imagePaths.length,
    hasPrompt: Boolean(mapping.promptPath),
    hasOutput: Boolean(mapping.outputNodeId),
    durationControllable: Boolean(mapping.durationPath),
    supportsAudio: mapping.audioPaths.length > 0 || hasNativeAudio(graph),
    styleFamily: null,
    summary: `${mapping.kind === "video" ? "Video" : "Image"} workflow with ${mapping.imagePaths.length} reference input(s)`,
    mapping,
    source: "heuristic",
  };
}

/** 只分析上传的 API graph，不碰数据库和文件，供登记前预检与单元测试使用。 */
export function buildComfyAdaptMeta(graph: ComfyGraph): ComfyAdaptMeta {
  return heuristicMeta(analyzeComfyWorkflow(graph), graph);
}

// ── 操作适配：编译结果 → ComfyUI 注入 ────────────────────────────────────

/**
 * 判断一个操作是不是 H3 的原生音视频合一生成（FL2VA / Ref2VA）：同一趟 latent 出立体声，
 * 不需要再单跑 TTS 或音频生成。
 *
 * 判定只看 `mapping`，不看传入的 `mode`（当前未参与判断）。
 */
export function isNativeAudioVideoOperation(
  mapping: Pick<ComfyWorkflowMapping, "h3Task" | "generatesAudio">,
  mode?: GenerationMode | string,
): boolean {
  // 带视频输出的 H3 workflow 一律原生带音频。
  if (mapping.h3Task) return true;
  // Seedance 一类原生音视频 provider 由 mapping 标记。
  if (mapping.generatesAudio === true) return true;
  return false;
}

/**
 * 把生成模式译成要注入的 H3 任务类型：`reference` / `edit` / `extend` 归 Ref2VA，
 * 其余（含未传）归 FL2VA；非 H3 workflow 用不到这个值。
 */
export function h3TaskForMode(mode?: GenerationMode | string): "fl2va" | "ref2va" | undefined {
  if (mode === "reference" || mode === "edit" || mode === "extend") return "ref2va";
  return "fl2va";
}

/**
 * 把 `PreparedInvocation` 的素材引用归类到 ComfyUI 的注入结构。
 *
 * `materialRefs` 是泛化的 `Record<string, unknown>[]`，只能按 key 取字段；取不到出处值的引用直接跳过。
 * 同一角色出现多张时按下标依次占用槽位，图片顺序即身份图、其后是风格图。
 */
export function resolveComfyMaterials(
  materialRefs: Record<string, unknown>[],
  mapping: ComfyWorkflowMapping,
): {
  firstFrame?: string;
  lastFrame?: string;
  /** 身份图 + 风格图，按顺序追加，数量由 refImageCapacity 截断 */
  images: string[];
  /** H3 Ref2VA 的运动视频参考 */
  motionVideos: string[];
  /** H3 Ref2VA 的 audio_follow / audio_reference 参考 */
  audios: string[];
  /** 经典 LoadAudio workflow 的驱动音频（非 H3） */
  drivingAudios: string[];
} {
  const isH3 = mapping.h3Task !== undefined;
  let firstFrame: string | undefined;
  let lastFrame: string | undefined;
  const images: string[] = [];
  const motionVideos: string[] = [];
  const audios: string[] = [];
  const drivingAudios: string[] = [];

  for (const ref of materialRefs) {
    const contentHash = typeof ref.contentHash === "string" ? ref.contentHash : undefined;
    const materialId = typeof ref.materialId === "string" ? ref.materialId : undefined;
    const value = contentHash ?? materialId;
    const role = typeof ref.semanticRole === "string" ? ref.semanticRole : "";
    if (!value) continue;

    switch (role) {
      case "first_frame":
        firstFrame = value;
        break;
      case "last_frame":
        lastFrame = value;
        break;
      case "identity":
      case "style":
        images.push(value);
        break;
      case "motion_reference":
        motionVideos.push(value);
        break;
      case "audio_reference":
        // H3 图的 `audio` 是 omni 参考音轨，非 H3 图才是 lipsync 的驱动音频：同一角色
        // 落到不同的注入槽位，由是否 H3 决定。
        if (isH3) {
          audios.push(value);
        } else {
          drivingAudios.push(value);
        }
        break;
      default:
        // 视频参考（不含其他角色）
        if (role === "video_reference") {
          motionVideos.push(value);
          // 带内嵌音轨的参考视频再挂一条音轨引用
          const audioTrackRef =
            typeof ref.audioTrackRef === "string" ? ref.audioTrackRef : undefined;
          if (audioTrackRef) audios.push(audioTrackRef);
        }
        break;
    }
  }

  return { firstFrame, lastFrame, images, motionVideos, audios, drivingAudios };
}

/**
 * 把编译好的操作调用译成 `ComfyInjectValues`，交给 `applyWorkflowInputs` 注入。
 *
 * 时长优先取 `params.durationSec`，回退 `promptPayload.durationSec`；帧数换算在注入层完成。
 * 像素尺寸缺省时不注入，沿用 workflow 自带值。
 */
export function prepareComfyInjectValues(
  invocation: Pick<PreparedInvocation, "promptPayload" | "materialRefs" | "params">,
  mapping: ComfyWorkflowMapping,
  projectDimensions?: { width: number; height: number },
): ComfyInjectValues {
  const promptPayload = invocation.promptPayload ?? {};
  const materialRefs = invocation.materialRefs ?? [];

  // 先把素材归类到注入结构
  const materials = resolveComfyMaterials(materialRefs, mapping);

  // 组装 H3 边槽位的 linkValues
  const linkValues: Record<string, string[]> = {};
  if (mapping.linkSlots && mapping.linkSlots.length > 0) {
    // 填首尾帧槽位
    for (const slot of mapping.linkSlots) {
      if (slot.role === "first_frame" && materials.firstFrame) {
        linkValues[slot.field] = [materials.firstFrame];
      } else if (slot.role === "last_frame" && materials.lastFrame) {
        linkValues[slot.field] = [materials.lastFrame];
      }
    }

    // 填 identity_ref 图片槽位（风格图接在身份图之后）
    const refImageSlots = mapping.linkSlots.filter(
      (s) => s.role === "identity_ref" && s.kind === "image",
    );
    if (refImageSlots.length > 0 && materials.images.length > 0) {
      for (let i = 0; i < Math.min(materials.images.length, refImageSlots.length); i++) {
        const slot = refImageSlots[i];
        if (slot) linkValues[slot.field] = [materials.images[i] ?? ""];
      }
    }

    // 填 motion_video 槽位
    const motionSlots = mapping.linkSlots.filter((s) => s.role === "motion_video");
    if (motionSlots.length > 0 && materials.motionVideos.length > 0) {
      for (let i = 0; i < Math.min(materials.motionVideos.length, motionSlots.length); i++) {
        const slot = motionSlots[i];
        if (slot) linkValues[slot.field] = [materials.motionVideos[i] ?? ""];
      }
    }

    // 填 audio_follow 槽位
    const audioSlots = mapping.linkSlots.filter((s) => s.kind === "audio");
    if (audioSlots.length > 0 && materials.audios.length > 0) {
      for (let i = 0; i < Math.min(materials.audios.length, audioSlots.length); i++) {
        const slot = audioSlots[i];
        if (slot) linkValues[slot.field] = [materials.audios[i] ?? ""];
      }
    }
  }

  // 时长从 params 或 promptPayload 取，单位秒
  const durationSec =
    typeof invocation.params?.durationSec === "number"
      ? invocation.params.durationSec
      : typeof promptPayload.durationSec === "number"
        ? promptPayload.durationSec
        : undefined;

  return {
    prompt: String(promptPayload.prompt ?? ""),
    negativePrompt: String(promptPayload.negative ?? ""),
    // 经典 LoadImage/音频路径（非 H3）
    imageNames: materials.images,
    audioNames: materials.drivingAudios,
    // H3 边槽位
    linkValues: Object.keys(linkValues).length > 0 ? linkValues : undefined,
    // 时长由 applyWorkflowInputs 换算成帧
    durationSec,
    // 像素尺寸
    width: projectDimensions?.width,
    height: projectDimensions?.height,
    // seed 来自 params
    seed:
      typeof invocation.params?.seed === "number" ? (invocation.params.seed as number) : undefined,
    // H3 权重 dtype 来自 params
    h3WeightDType:
      typeof invocation.params?.h3WeightDType === "string"
        ? (invocation.params.h3WeightDType as ComfyInjectValues["h3WeightDType"])
        : undefined,
  };
}

/**
 * 操作到 ComfyUI 的完整适配入口：收下 `PreparedInvocation` 和 `ComfyWorkflowMapping`，
 * 返回可直接交给 `applyWorkflowInputs` 的 `ComfyInjectValues`。
 */
export function adaptOperationToComfy(
  invocation: Pick<PreparedInvocation, "promptPayload" | "materialRefs" | "params">,
  mapping: ComfyWorkflowMapping,
  projectDimensions?: { width: number; height: number },
): ComfyInjectValues {
  return prepareComfyInjectValues(invocation, mapping, projectDimensions);
}

/** 从 LLM 回复里取出第一个 JSON 对象，容忍 ``` 围栏与前后说明文字；取不到返回 null。 */
function parseJsonObject(text: string): Record<string, unknown> | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced?.[1] ?? text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(body.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * 用默认文本模型复核结构探测结果，只补 `ComfyAdaptMeta` 的几个字段。
 *
 * 模型与凭证走 `defaultTextModelName(db, "")` —— 项目为空，只解析系统层连接；
 * system prompt 是 `comfy-workflow-adaptation` skill 的正文，workflow JSON 截断到 24k 字符。
 * 调用不传 purpose，按 `worker_text` 计（超时 300s、输出上限取 provider 能力位）；也不传
 * `abortSignal`，取消只能等策略超时。没配模型、skill 缺失、回复不是 JSON 对象或调用失败都返回 null，
 * 调用方保留启发式结果。
 */
async function enrichWithLlm(
  db: MarkArtLandDb,
  workflowJson: string,
  mapping: ComfyWorkflowMapping,
): Promise<Partial<ComfyAdaptMeta> | null> {
  const skill = skillSource().find("comfy-workflow-adaptation");
  const model = defaultTextModelName(db, "");
  if (!skill || !model) return null;

  const llm = buildRecordingLlmClient(db, "", "comfy:adaptation");
  const user = `Deterministic analysis:\n${JSON.stringify(mapping)}\n\nWorkflow JSON:\n${workflowJson.slice(0, 24_000)}`;
  const response = await llm.call({
    system: skill.instructions,
    messages: [{ role: "user", content: user }],
    tools: [],
    model,
  });

  const parsed = parseJsonObject(response.text);
  if (!parsed) return null;

  const fam = parsed.styleFamily;
  const styleFamily = fam === "2d" || fam === "3d" || fam === "realpeople" ? fam : null;
  return {
    maxReferenceImages:
      typeof parsed.maxReferenceImages === "number"
        ? parsed.maxReferenceImages
        : mapping.imagePaths.length,
    supportsAudio: Boolean(parsed.supportsAudio),
    styleFamily,
    summary: typeof parsed.summary === "string" ? parsed.summary : undefined,
    source: "llm",
  };
}

/**
 * 跑一份上传 workflow 的完整适配，把状态写回 `comfy_api_files` 行，调用方可以不等它。
 *
 * 结论：既有提示词输入又有输出节点，或至少有一个参考图位，才算 `ready`；否则记 `failed` 并带上
 * 面向用户的 errorReason。文件不存在时什么都不做；解析或写法出错时把该行标成 `failed`，
 * 不让异常冒到 fire-and-forget 的调用方。
 */
export async function adaptComfyWorkflow(db: MarkArtLandDb, fileId: string): Promise<void> {
  const file = db.select().from(comfyApiFiles).where(eq(comfyApiFiles.id, fileId)).get();
  if (!file) return;

  try {
    const graph = JSON.parse(file.json) as ComfyGraph;
    const mapping = analyzeComfyWorkflow(graph);
    let meta = buildComfyAdaptMeta(graph);

    try {
      const enrichment = await enrichWithLlm(db, file.json, mapping);
      if (enrichment) meta = { ...meta, ...enrichment };
    } catch {
      // LLM 不可用或报错——保留启发式结果
    }

    const usable = meta.hasOutput && (meta.hasPrompt || meta.maxReferenceImages > 0);
    if (!usable) {
      db.update(comfyApiFiles)
        .set({
          status: "failed",
          errorReason: "No prompt input or output node found — is this an API-format workflow?",
          meta: JSON.stringify(meta),
        })
        .where(eq(comfyApiFiles.id, fileId))
        .run();
      return;
    }

    db.update(comfyApiFiles)
      .set({ status: "ready", errorReason: null, kind: meta.kind, meta: JSON.stringify(meta) })
      .where(eq(comfyApiFiles.id, fileId))
      .run();
  } catch (err) {
    db.update(comfyApiFiles)
      .set({
        status: "failed",
        errorReason: err instanceof Error ? err.message : "adaptation failed",
      })
      .where(eq(comfyApiFiles.id, fileId))
      .run();
  }
}
