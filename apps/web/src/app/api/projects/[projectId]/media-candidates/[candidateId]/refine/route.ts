/**
 * 图像精修受理（局部重绘 / 标记重绘 / 光影重生成）：把一次精修请求冻结进 `image_refinement` 任务。
 *
 * 数据通道：候选条的精修入口 → 本路由（multipart：`spec` + 可选 `mask` / `markup`）→ 校验与落盘 →
 * `taskCenter.createOrReuseActive` → `imageRefinementWorker` 执行。
 * 边界：全部校验在入队前完成，失败不留任务、已落盘的上传文件随即删除；**不改目标的生成状态**
 * （精修失败不能让当前已采用的图从工作面消失）。
 * 安全：`requireProject`，候选按 `projectId` 收窄；能力 fail-closed，不可用即 409。
 * 响应体不含 Data Root 路径。
 */
import { serverContext } from "@/lib/server/context";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { decodeImageRaw, probeImageDimensions } from "@/lib/server/ffmpeg";
import { requireProject } from "@/lib/server/guard";
import { binarizeMask } from "@/lib/server/imageMaskComposite";
import {
  type RefineMode,
  refineModeUnavailableReason,
  resolveImageRefineCapabilities,
} from "@/lib/server/imageRefineCapability";
import { resolveRefineSource } from "@/lib/server/imageRefineSource";
import { REFINE_UPLOAD_MAX_BYTES, RefineSpecSchema } from "@/lib/server/imageRefineSpec";
import { RequestBodyError, readFormDataBody } from "@/lib/server/requestSecurity";
import { discardStoredFile, storeBytes } from "@/lib/server/storage";
import { assertTaskEntrypoint } from "@/lib/server/taskCreationPolicy";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { resolveDataPath } from "@muvka/db";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string; candidateId: string }> };

function error(code: string, status: number, extra: Record<string, unknown> = {}) {
  return NextResponse.json({ error: code, ...extra }, { status });
}

/** 把一个上传的 PNG 字节落盘；返回 data ref。 */
function storeUpload(
  db: Parameters<typeof storeBytes>[0],
  bytes: Uint8Array,
  stored: string[],
): string {
  const ref = storeBytes(db, bytes, "images", "image/png");
  stored.push(ref);
  return ref;
}

/**
 * 受理一次精修。
 *
 * 输入：`multipart/form-data`——`spec`（JSON，`RefineSpecSchema`）；`inpaint` 必带 `mask`（PNG，白 = 编辑），
 * `mark_edit` 可带 `markup`（带透明通道的标记层 PNG），其他组合一律 400 `invalid_input`。
 * 输出：200 `{ ...TaskSubmissionResponse, taskId }`。
 * 错误：404 `not_found`；400 `invalid_input` / `invalid_content_type` / `refine_mask_invalid` /
 * `refine_markup_invalid` / `refine_mask_empty`；413 `resource_too_large`；409 `refine_source_not_ready` /
 * `refine_source_too_large` / `model_not_configured` / `refine_capability_unverified`（带 `mode`、`reason`）。
 * 副作用：入队前最多落盘蒙版与标记层两个文件；任何失败路径都会删除它们。
 */
export async function POST(req: Request, ctx: Params) {
  const { projectId, candidateId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return error("not_found", 404);

  let form: FormData;
  try {
    form = await readFormDataBody(req, REFINE_UPLOAD_MAX_BYTES);
  } catch (caught) {
    if (caught instanceof RequestBodyError) {
      if (caught.code === "payload_too_large") return error("resource_too_large", 413);
      if (caught.code === "invalid_content_type") return error("invalid_content_type", 400);
      return error("invalid_input", 400);
    }
    // multipart 解析自身的失败：只回稳定 code，不带解析器消息。
    if (caught instanceof TypeError) return error("invalid_input", 400);
    throw caught;
  }

  const rawSpec = form.get("spec");
  let specJson: unknown;
  try {
    specJson = typeof rawSpec === "string" ? JSON.parse(rawSpec) : null;
  } catch {
    return error("invalid_input", 400);
  }
  const parsed = RefineSpecSchema.safeParse(specJson);
  if (!parsed.success) return error("invalid_input", 400);
  const spec = parsed.data;

  const maskFile = form.get("mask");
  const markupFile = form.get("markup");
  const hasMask = maskFile instanceof File;
  const hasMarkup = markupFile instanceof File;
  // 上传文件与模式必须对得上：蒙版只属于局部重绘，标记层只属于标记重绘。
  if (
    (spec.mode === "inpaint" && !hasMask) ||
    (spec.mode !== "inpaint" && hasMask) ||
    (spec.mode !== "mark_edit" && hasMarkup)
  ) {
    return error("invalid_input", 400);
  }

  const { db, taskCenter } = serverContext();
  const source = await resolveRefineSource(db, projectId, candidateId, req.signal);
  if (!source.ok) {
    return source.reason === "not_found" ? error("not_found", 404) : error(source.reason, 409);
  }

  const model = spec.model ?? defaultModelRefForKind(db, projectId, "image");
  if (!model) return error("model_not_configured", 409);
  const unavailable = refineModeUnavailableReason(
    resolveImageRefineCapabilities(db, projectId, model),
    spec.mode as RefineMode,
  );
  if (unavailable) {
    return error("refine_capability_unverified", 409, { mode: spec.mode, reason: unavailable });
  }

  const stored: string[] = [];
  const cleanup = () => {
    for (const ref of stored) discardStoredFile(ref);
  };
  try {
    let maskRef: string | undefined;
    let markupOverlayRef: string | undefined;

    if (maskFile instanceof File) {
      const ref = storeUpload(db, new Uint8Array(await maskFile.arrayBuffer()), stored);
      try {
        const dims = await probeImageDimensions(resolveDataPath(ref), req.signal);
        if (dims.width !== source.width || dims.height !== source.height) {
          throw new Error("size_mismatch");
        }
      } catch (caught) {
        if (req.signal.aborted) throw caught;
        cleanup();
        return error("refine_mask_invalid", 400);
      }
      const raw = await decodeImageRaw(resolveDataPath(ref), { pixFmt: "gray" }, req.signal);
      if (!binarizeMask(raw).some((value) => value === 1)) {
        cleanup();
        return error("refine_mask_empty", 400);
      }
      maskRef = ref;
    }

    if (markupFile instanceof File) {
      const ref = storeUpload(db, new Uint8Array(await markupFile.arrayBuffer()), stored);
      try {
        const dims = await probeImageDimensions(resolveDataPath(ref), req.signal);
        if (dims.width !== source.width || dims.height !== source.height) {
          throw new Error("size_mismatch");
        }
      } catch (caught) {
        if (req.signal.aborted) throw caught;
        cleanup();
        return error("refine_markup_invalid", 400);
      }
      const raw = await decodeImageRaw(resolveDataPath(ref), { pixFmt: "rgba" }, req.signal);
      let drawn = false;
      for (let i = 3; i < raw.data.length; i += 4) {
        if ((raw.data[i] ?? 0) > 0) {
          drawn = true;
          break;
        }
      }
      // 标记层全透明等于没画：删掉文件，按「无标记」处理。
      if (drawn) markupOverlayRef = ref;
      else discardStoredFile(stored.splice(stored.indexOf(ref), 1)[0] ?? ref);
    }

    assertTaskEntrypoint("image_refinement", "page_route");
    const result = taskCenter.createOrReuseActive({
      projectId,
      type: "image_refinement",
      relatedObject: { kind: source.candidate.targetKind, id: source.candidate.targetId },
      model,
      description: `Refine image (${spec.mode})`,
      payload: {
        refine: {
          mode: spec.mode,
          sourceCandidateId: source.candidate.id,
          sourceRef: source.candidate.filePath,
          sourceSha256: source.sha256,
          width: source.width,
          height: source.height,
          ...(maskRef ? { maskRef } : {}),
          ...(markupOverlayRef ? { markupOverlayRef } : {}),
          ...(spec.mode === "inpaint" ? { prompt: spec.prompt, featherPx: spec.featherPx } : {}),
          ...(spec.mode === "mark_edit" ? { instruction: spec.instruction } : {}),
          ...(spec.mode === "view_relight" ? { lighting: spec.lighting } : {}),
        },
      },
    });
    // 命中复用时新上传的文件没有任何任务引用，立即回收。
    if (result.reused) cleanup();
    const submission = emptyTaskSubmission();
    addTaskSubmission(submission, result);
    return NextResponse.json({ ...submission, taskId: result.task.id });
  } catch (caught) {
    cleanup();
    throw caught;
  }
}
