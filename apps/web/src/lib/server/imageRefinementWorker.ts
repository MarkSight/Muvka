/**
 * 图像精修 worker（D-707）：局部重绘、标记重绘、光影重生成三种模式共用同一条派发与登记流程。
 *
 * 与常规出图的区别：精修永远不写目标的生成状态（不 `generating`、不 `failed`），失败也不让当前已采用的图
 * 从工作面消失；结果只登记为一条带血缘的新候选，从不自动选中，必须由用户选用。
 * 续跑：每个阶段都有持久化事实（任务诊断 `imageDispatch` 与 `imageRefine` 检查点）。派发一旦记了
 * `dispatching` 就绝不重提；`produced` 之后重启只重做本地合成与登记；候选登记按 `derivation_key` 幂等。
 * 取消：派发前中止无副作用；派发后中止保留已落盘结果，但不登记候选。
 * 依赖注入：派发与计费、连续性评估都在 `workers.ts` 里（`billedMediaDispatch` 等是它的模块内函数），
 * 本模块不反向 import 它，由注册节点把实现经 {@link ImageRefinementDeps} 传进来。
 *
 * @see docs/designs/2026-11-05-图像精修.md（D-707）
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  type MuvkaDb,
  materializeForProvider,
  mediaCandidates,
  resolveDataPath,
  tasks,
} from "@muvka/db";
import {
  type GenerationIntent,
  GenerationIntentSchema,
  LightingSpecSchema,
  type MediaDerivationParams,
  newId,
  refineDerivationKey,
} from "@muvka/shared";
import { type TaskRow, recordTaskOutputDiagnostic } from "@muvka/tasks";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { type RawImage, decodeImageRaw, encodeRawImagePng, probeImageDimensions } from "./ffmpeg";
import {
  binarizeMask,
  compositeMaskedRgb,
  overlayRgba,
  verifyUnmaskedPixels,
} from "./imageMaskComposite";
import { REFINE_GEOMETRY_TOLERANCE } from "./imageRefineSpec";
import {
  imageTaskFailure,
  imageTaskResumePoint,
  recordImageTaskProgress,
} from "./imageTaskRecovery";
import { mediaCandidateBodyHash, recordDerivedMediaCandidate } from "./mediaCandidates";
import { composeRefinePrompt } from "./promptGeneration";
import { buildGenerationEnvelope } from "./promptInjectionPolicy";
import { discardStoredFile, storageRoot, storeBytes } from "./storage";
import { recordUnitUsage } from "./usage";

/** 精修任务 payload 里冻结的请求（D-706 第 5 步）；worker 只信它，不回读候选当前状态。 */
const RefinePayloadSchema = z
  .object({
    mode: z.enum(["inpaint", "mark_edit", "view_relight"]),
    sourceCandidateId: z.string().min(1),
    sourceRef: z.string().min(1),
    sourceSha256: z.string().nullable().default(null),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    maskRef: z.string().min(1).optional(),
    markupOverlayRef: z.string().min(1).optional(),
    prompt: z.string().optional(),
    featherPx: z.number().int().min(0).max(64).optional(),
    instruction: z.string().optional(),
    lighting: LightingSpecSchema.optional(),
  })
  .passthrough();

type RefinePayload = z.infer<typeof RefinePayloadSchema>;

/** `resolveProvider` 返回给 worker 的最小事实：只含计费 / 引用容量 / 调度释放所需信息。 */
export interface ImageRefinementProvider {
  providerId: string;
  modelName: string;
  /** `identity_ref` 槽位上限；决定标记重绘能否把原图作为第二张参考。 */
  referenceLimit: number;
  /** 提交给远端后是否释放调度槽位（本地 ComfyUI 不释放）。 */
  releasesSlotAfterSubmit: boolean;
}

/** 候选登记后评估连续性所需的只读信息。 */
export interface ImageRefinementAssessInput {
  candidateId: string;
  targetKind: string;
  targetId: string;
  mediaPath: string;
  generationSnapshotRef: string | null;
  inputFingerprint: string | null;
}

/** 由 `workers.ts` 注册节点注入的外部能力；测试里用 mock 实现。 */
export interface ImageRefinementDeps {
  /** 按任务模型解析 provider；解析失败直接抛。 */
  resolveProvider(model: string | null): ImageRefinementProvider;
  /**
   * 整体计费并派发一次出图，返回结果的 data ref。`requestRef` 按逻辑请求稳定，重试不重复计费；
   * 受理回执经 `onAccepted` 立即回传，由 worker 持久化。
   */
  dispatch(input: {
    provider: ImageRefinementProvider;
    intent: GenerationIntent;
    requestRef: string;
    signal: AbortSignal | undefined;
    onAccepted: (remoteJobId: string) => void;
  }): Promise<string>;
  /** 对继承了快照的受管子候选写门证据；失败只记审计，不让已完成的精修失败。 */
  assessCandidate(input: ImageRefinementAssessInput): Promise<void>;
}

/** 本地确定性失败：不可重试，错误码写进 message 前缀，与任务失败原因的 `码:说明` 形状一致。 */
export class RefineError extends Error {
  readonly code: string;
  readonly retry = { retry: false, nextAction: "inspect_failure" };
  constructor(code: string, detail: string) {
    super(`${code}: ${detail}`);
    this.name = "RefineError";
    this.code = code;
  }
}

/** 读任务行里持久化的精修检查点（任务行由任务中心写，这里只读最新值）。 */
function readCheckpoint(
  db: MuvkaDb,
  task: TaskRow,
): { annotatedRef?: string; compositeRef?: string } {
  const row = db
    .select({ payload: tasks.payload })
    .from(tasks)
    .where(and(eq(tasks.id, task.id), eq(tasks.projectId, task.projectId)))
    .get();
  const diagnostics = row?.payload.outputDiagnostics as Record<string, unknown> | undefined;
  const value = diagnostics?.imageRefine;
  return value && typeof value === "object"
    ? (value as { annotatedRef?: string; compositeRef?: string })
    : {};
}

function refExists(ref: string | undefined): ref is string {
  if (!ref) return false;
  try {
    return existsSync(resolveDataPath(ref));
  } catch {
    return false;
  }
}

/** 来源字节摘要必须与入队时冻结的一致：不一致说明文件在排队期间被改写，拒绝基于它精修。 */
export function assertSourceUnchanged(payload: {
  sourceRef: string;
  sourceSha256: string | null;
}): void {
  if (payload.sourceSha256 === null) return;
  const actual = mediaCandidateBodyHash({ filePath: payload.sourceRef });
  if (actual !== payload.sourceSha256) {
    throw new RefineError("refine_source_changed", "the source image changed after submission");
  }
}

/** 编码 PNG 到工作目录再读回字节落盘（ffmpeg 只写路径，存储只收字节）。 */
async function storeEncodedPng(
  db: MuvkaDb,
  workDir: string,
  raw: RawImage,
  signal: AbortSignal | undefined,
): Promise<string> {
  const path = join(workDir, `${newId("enc")}.png`);
  await encodeRawImagePng(raw, path, signal);
  return storeBytes(db, readFileSync(path), "images", "image/png");
}

/** 标记重绘：把标记层按 alpha 合成到原图，得到交给模型的标注图。 */
async function ensureAnnotatedRef(
  db: MuvkaDb,
  task: TaskRow,
  payload: RefinePayload,
  workDir: string,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  if (payload.mode !== "mark_edit" || !payload.markupOverlayRef) return undefined;
  const saved = readCheckpoint(db, task);
  if (refExists(saved.annotatedRef)) return saved.annotatedRef;
  const src = await decodeImageRaw(
    materializeForProvider(payload.sourceRef),
    { pixFmt: "rgb24" },
    signal,
  );
  const overlay = await decodeImageRaw(
    materializeForProvider(payload.markupOverlayRef),
    { pixFmt: "rgba", width: src.width, height: src.height },
    signal,
  );
  const annotatedRef = await storeEncodedPng(db, workDir, overlayRgba(src, overlay), signal);
  recordTaskOutputDiagnostic(db, task, "imageRefine", { ...saved, annotatedRef });
  return annotatedRef;
}

/** 局部重绘的本地合成与自检：编辑区外逐像素等于源图，编辑区内取生成图（按羽化混合）。 */
async function ensureCompositeRef(
  db: MuvkaDb,
  task: TaskRow,
  payload: RefinePayload,
  resultRef: string,
  workDir: string,
  signal: AbortSignal | undefined,
): Promise<string> {
  const saved = readCheckpoint(db, task);
  if (refExists(saved.compositeRef)) return saved.compositeRef;
  if (!payload.maskRef) throw new RefineError("refine_mask_invalid", "the mask is missing");

  const srcPath = materializeForProvider(payload.sourceRef);
  const resultPath = materializeForProvider(resultRef);
  const src = await decodeImageRaw(srcPath, { pixFmt: "rgb24" }, signal);
  const generated = await probeImageDimensions(resultPath, signal);
  // 宽高比超差不拉伸变形：直接判几何不符，由用户换参数重试
  const srcAspect = src.width / src.height;
  const drift = Math.abs(generated.width / generated.height - srcAspect) / srcAspect;
  if (drift > REFINE_GEOMETRY_TOLERANCE) {
    throw new RefineError(
      "refine_result_geometry_mismatch",
      `result ${generated.width}x${generated.height} does not match source ${src.width}x${src.height}`,
    );
  }
  const gen = await decodeImageRaw(
    resultPath,
    { pixFmt: "rgb24", width: src.width, height: src.height },
    signal,
  );
  const maskRaw = await decodeImageRaw(
    materializeForProvider(payload.maskRef),
    { pixFmt: "gray", width: src.width, height: src.height },
    signal,
  );
  const editMask = binarizeMask(maskRaw);
  const composite = compositeMaskedRgb({
    src,
    gen,
    editMask,
    featherPx: payload.featherPx ?? 0,
  });
  const compositeRef = await storeEncodedPng(db, workDir, composite, signal);
  // 对最终落盘的输出再解码自检：构造保证之外的第二道防线，抓编码或存储环节的意外改写
  const stored = await decodeImageRaw(
    materializeForProvider(compositeRef),
    { pixFmt: "rgb24" },
    signal,
  );
  const mismatch = verifyUnmaskedPixels(src, stored, editMask);
  if (mismatch) {
    discardStoredFile(compositeRef);
    throw new RefineError(
      "refine_composite_mismatch",
      `pixel outside the mask changed at ${mismatch.x},${mismatch.y}`,
    );
  }
  recordTaskOutputDiagnostic(db, task, "imageRefine", { ...saved, compositeRef });
  return compositeRef;
}

/** 按模式组装派发意图（D-707 第 3 步）：素材角色与提示词都是确定性的。 */
function buildRefineIntent(
  db: MuvkaDb,
  projectId: string,
  targetKind: string,
  payload: RefinePayload,
  provider: ImageRefinementProvider,
  annotatedRef: string | undefined,
): { intent: GenerationIntent; prompt: string } {
  let prompt: string;
  let material: { role: "edit_source" | "edit_mask" | "identity_ref"; value: string }[];
  if (payload.mode === "inpaint") {
    if (!payload.maskRef || !payload.prompt) {
      throw new RefineError("refine_mask_invalid", "inpaint needs a mask and a prompt");
    }
    prompt = composeRefinePrompt({ mode: "inpaint", prompt: payload.prompt });
    material = [
      { role: "edit_source", value: payload.sourceRef },
      { role: "edit_mask", value: payload.maskRef },
    ];
  } else if (payload.mode === "mark_edit") {
    if (!payload.instruction) {
      throw new RefineError("refine_markup_invalid", "mark_edit needs an instruction");
    }
    const sourceIncluded = Boolean(annotatedRef) && provider.referenceLimit >= 2;
    prompt = composeRefinePrompt({
      mode: "mark_edit",
      instruction: payload.instruction,
      hasMarkup: Boolean(annotatedRef),
      sourceIncluded,
    });
    material = annotatedRef
      ? [
          { role: "identity_ref", value: annotatedRef },
          ...(sourceIncluded ? [{ role: "identity_ref" as const, value: payload.sourceRef }] : []),
        ]
      : [{ role: "identity_ref", value: payload.sourceRef }];
  } else {
    if (!payload.lighting) {
      throw new RefineError("refine_markup_invalid", "view_relight needs a lighting spec");
    }
    prompt = composeRefinePrompt({ mode: "view_relight", lighting: payload.lighting });
    material = [{ role: "identity_ref", value: payload.sourceRef }];
  }
  // aspect / resolution 与常规出图同一口径
  const envelope = buildGenerationEnvelope(
    db,
    projectId,
    targetKind as "asset" | "derived_asset" | "storyboard",
    {},
  );
  const intent = GenerationIntentSchema.parse({
    modality: "image",
    content: { text: prompt },
    aspect: envelope.aspect,
    resolution: envelope.resolution,
    material,
  });
  return { intent, prompt };
}

/** 各模式写入血缘表的衍生参数。 */
function derivationParams(
  payload: RefinePayload,
  provider: ImageRefinementProvider,
  hasMarkup: boolean,
): MediaDerivationParams {
  const model = `${provider.providerId}::${provider.modelName}`;
  if (payload.mode === "inpaint") {
    return {
      kind: "inpaint",
      prompt: payload.prompt ?? "",
      featherPx: payload.featherPx ?? 0,
      model,
    };
  }
  if (payload.mode === "mark_edit") {
    return { kind: "mark_edit", instruction: payload.instruction ?? "", hasMarkup, model };
  }
  if (!payload.lighting) throw new RefineError("refine_markup_invalid", "lighting is missing");
  return { kind: "view_relight", lighting: payload.lighting, model };
}

/**
 * 执行一次精修任务。成功时恰好多出一条 `derivation_key = refine:<taskId>` 的未选中候选；
 * 目标状态不变。`releaseSchedulingSlot` 在远端受理后按 provider 策略调用。
 */
export async function runImageRefinement(
  db: MuvkaDb,
  task: TaskRow,
  signal: AbortSignal | undefined,
  releaseSchedulingSlot: () => void,
  deps: ImageRefinementDeps,
): Promise<void> {
  const target = task.relatedObject;
  if (!target?.id) throw new Error("Task has no related object");
  const parsed = RefinePayloadSchema.safeParse(task.payload.refine);
  if (!parsed.success)
    throw new RefineError("refine_payload_invalid", "the refine request is malformed");
  const payload = parsed.data;
  const key = refineDerivationKey(task.id);

  // 上次已登记、任务收尾前才被回收：直接成功，不重复任何步骤
  const registered = db
    .select({ id: mediaCandidates.id })
    .from(mediaCandidates)
    .where(
      and(eq(mediaCandidates.projectId, task.projectId), eq(mediaCandidates.derivationKey, key)),
    )
    .get();
  if (registered) return;

  const point = imageTaskResumePoint(db, { projectId: task.projectId, taskId: task.id });
  if (point.kind === "blocked") throw point.error;

  const workDir = join(storageRoot(db), "work", newId("rfn"));
  mkdirSync(workDir, { recursive: true });
  let submittedJobId: string | undefined;
  let generatedRef: string | undefined =
    point.kind === "resume_local" ? point.resultRef : undefined;
  try {
    assertSourceUnchanged(payload);
    const provider = deps.resolveProvider(task.model ?? null);
    const annotatedRef = await ensureAnnotatedRef(db, task, payload, workDir, signal);

    const { intent, prompt } = buildRefineIntent(
      db,
      task.projectId,
      target.kind,
      payload,
      provider,
      annotatedRef,
    );
    if (!generatedRef) {
      signal?.throwIfAborted();
      const onAccepted = (remoteJobId: string) => {
        submittedJobId = remoteJobId;
        recordImageTaskProgress(db, task, "accepted", { remoteJobId });
        if (provider.releasesSlotAfterSubmit) releaseSchedulingSlot();
      };
      // 先写 dispatching 再发请求：此后无论怎么失败都不会重新提交
      recordImageTaskProgress(db, task, "dispatching");
      generatedRef = await deps.dispatch({
        provider,
        intent,
        requestRef: `image-refine:${task.id}`,
        signal,
        onAccepted,
      });
      recordImageTaskProgress(db, task, "produced", {
        remoteJobId: submittedJobId,
        resultRef: generatedRef,
      });
    }
    signal?.throwIfAborted();

    const finalRef =
      payload.mode === "inpaint"
        ? await ensureCompositeRef(db, task, payload, generatedRef, workDir, signal)
        : generatedRef;
    signal?.throwIfAborted();

    const recorded = recordDerivedMediaCandidate(db, {
      projectId: task.projectId,
      targetKind: target.kind as "asset" | "derived_asset" | "storyboard",
      targetId: target.id,
      mediaKind: "image",
      filePath: finalRef,
      derivation: { params: derivationParams(payload, provider, Boolean(annotatedRef)), key },
      sources: [
        {
          role: "base",
          sourceCandidateId: payload.sourceCandidateId,
          sourceRef: payload.sourceRef,
        },
        ...(payload.mode === "inpaint" && payload.maskRef
          ? [{ role: "mask" as const, sourceCandidateId: null, sourceRef: payload.maskRef }]
          : []),
        ...(annotatedRef
          ? [{ role: "markup" as const, sourceCandidateId: null, sourceRef: annotatedRef }]
          : []),
      ],
      prompt,
      model: provider.modelName,
      snapshot: "parent_snapshot",
    });
    if ("error" in recorded)
      throw new RefineError(recorded.error, "the refined candidate could not be recorded");

    // 精修结果永远等用户选用：只写门证据，不调用 selectMediaCandidate；评估失败不让已完成的精修失败
    if (recorded.candidate.generationSnapshotRef) {
      try {
        await deps.assessCandidate({
          candidateId: recorded.candidate.id,
          targetKind: target.kind,
          targetId: target.id,
          mediaPath: finalRef,
          generationSnapshotRef: recorded.candidate.generationSnapshotRef,
          inputFingerprint: recorded.candidate.inputFingerprint,
        });
      } catch {
        // 门证据缺失时候选保持未验证，选用时会被门拦住；不改变精修结果
      }
    }
    recordUnitUsage(db, {
      projectId: task.projectId,
      source: `task:${task.type}`,
      serviceKind: "image",
      providerId: provider.providerId,
      model: provider.modelName,
      units: 1,
    });
    recordImageTaskProgress(db, task, "completed", {
      remoteJobId: submittedJobId,
      resultRef: generatedRef,
    });
  } catch (original) {
    if (signal?.aborted || original instanceof RefineError) throw original;
    const failure = imageTaskFailure(original, {
      taskId: task.id,
      remoteJobId: submittedJobId,
      resultRef: generatedRef,
    });
    // 只有确认未受理的分支清掉派发标记；其余保留先前已持久化的事实供重启判定
    if (!("imageTaskId" in failure)) recordImageTaskProgress(db, task, "not_accepted");
    throw failure;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
